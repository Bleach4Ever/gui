// Isolated process: the Electron stub must not replace modules used by other fast tests.
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AgentId, SubagentItem } from '../../src/shared/types'
import { ELECTRON_EXPORTS } from '../electron-stand-in'
import { type FakePlan, finish } from '../fixtures/fake-acp-agent'

const userData = await mkdtemp(join(tmpdir(), 'gui-chat-subagent-'))
const noop = () => undefined
mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: () => userData,
    getAppPath: () => userData,
    getVersion: () => '0.0.0',
    whenReady: () => new Promise(noop),
  }),
}))

// This computer's login shell, home and git settings have no part in it, nor has what
// another test left in GUI_PATH. PATH is set by name: on Windows a copy has only `Path`.
const own = { HOME: userData, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
Object.assign(process.env, own)
const shellEnv = { ...(await import('../../src/main/shell-env')) }
mock.module('../../src/main/shell-env', () => ({
  ...shellEnv,
  getShellEnv: async () => ({ ...process.env, PATH: process.env.PATH }),
  addToPath: async () => {},
}))

const log = join(userData, 'log')
const planFile = join(userData, 'plan')
const agent = {
  command: process.execPath,
  args: [join(import.meta.dirname, '..', 'fixtures', 'fake-acp-agent.ts')],
  env: { FAKE_LOG: log, FAKE_PLAN: planFile },
}
await writeFile(join(userData, 'agents.json'), JSON.stringify({ Fake: agent }))
const FAKE = 'custom:Fake' as AgentId

const history = await import('../../src/main/history')
const { agentHealth } = await import('../../src/main/agent-status')
const { setAutoApprove } = await import('../../src/main/auto-approve')
const { ChatController } = await import('../../src/main/chat')
const { trust, untrust } = await import('../../src/main/trust')
const store = agentHealth as unknown as {
  check: (id: AgentId) => Promise<void>
  set: (id: AgentId, patch: { status: 'ready' }) => void
}
store.check = () => Promise.resolve()
await agentHealth.rescan()
store.set(FAKE, { status: 'ready' })

async function until(what: string, holds: () => boolean) {
  for (let i = 0; i < 4000; i++) {
    if (holds()) return
    await sleep(5)
  }
  assert.fail(`Never happened: ${what}`)
}
/** What the agent and the snapshots did in this scene, in order; `pid` is the agent's last. */
const steps = () =>
  readFileSync(log, 'utf8')
    .split('\n')
    .flatMap((line) => (line ? [line.split(' ')[0]] : []))
const agentPid = () => Number(readFileSync(log, 'utf8').trim().split(' ').at(-1))
/** Ends the work of a subagent. */
const end = (id: string) => writeFileSync(finish(planFile, id), '')

/**
 * Removes a file or folder of the test's. Windows holds a folder a process worked in for a moment
 * after that has ended, and Bun's `rm` tries only once, whatever its `maxRetries`.
 */
async function remove(path: string) {
  for (let i = 0; ; i++) {
    try {
      return await rm(path, { recursive: true, force: true })
    } catch (error) {
      const { code = '' } = error as NodeJS.ErrnoException
      if (i === 50 || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(code)) throw error
      await sleep(100)
    }
  }
}
/** What stays in the temporary folder says nothing of Gui: a test that passed still does. */
const cleanUp = () =>
  remove(userData).catch((error) => console.log(`Left behind: ${error.message}`))

let folders = 0
/** One scene: a chat of its own, whose first message has the agent do as `plan` says. */
async function scene(
  plan: FakePlan,
  act: (chat: Awaited<ReturnType<typeof open>>) => Promise<void>,
) {
  writeFileSync(log, '')
  writeFileSync(planFile, JSON.stringify(plan))
  for (const id of ['helper', 'nested']) await remove(finish(planFile, id))
  const chat = await open()
  try {
    await act(chat)
  } finally {
    await chat.controller.dispose()
    history.releaseHistoryFile(chat.file)
    // Closing a chat ends its agent, which on Windows holds the folder until it's gone.
    const pids = readFileSync(log, 'utf8').match(/\d+$/gm) ?? []
    for (const pid of new Set(pids)) await until(`agent ${pid} ended`, () => !alive(Number(pid)))
  }
}
function alive(pid: number) {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}
async function open() {
  const root = join(userData, `project-${++folders}`)
  await mkdir(root)
  await trust(root)
  setAutoApprove(root, false)
  const file = await history.claimHistoryFile(root)
  const checkpoints = {
    snapshot: async (message: string) => {
      appendFileSync(log, `${message.split(' ')[0]}\n`)
      return 'a'.repeat(40)
    },
    diff: async () => [],
    turnSlot: () => ({ ready: Promise.resolve(), release: noop }),
    storeEarly: noop,
  }
  const controller = new ChatController(root, checkpoints as never, {
    agentId: FAKE,
    docked: false,
    saved: null,
    historyFile: file,
    recordings: { retain: noop, attachments: async () => [] } as never,
    toolAccess: () => null,
    viewport: () => null,
    startupReport: () => '',
  })
  const turn = () => controller.snapshot().turns.at(-1)
  const helper = (id = 'helper') =>
    turn()?.items.find((item): item is SubagentItem => item.kind === 'subagent' && item.id === id)
  return {
    root,
    file,
    controller,
    turn,
    helper,
    meta: () => controller.snapshot().meta,
    /** Sends a message, and gives Gui a moment with the agent's answer; the helper goes on. */
    async answered() {
      const { length } = steps()
      assert.equal(controller.send('Do it with a helper'), true)
      await until('the agent answered', () => steps().includes('prompt', length))
      await until('the helper is there', () => helper() !== undefined)
      await sleep(100)
    },
    over: () => until('the turn ended', () => !controller.busy),
  }
}

try {
  // The helper outlives the answer: the message is at work until it's done, and so is its Undo.
  await scene({ subagent: {} }, async ({ controller, turn, helper, meta, answered }) => {
    await answered()
    assert.equal(helper()?.status, 'running', 'a subagent still at work was shown as done')
    assert.equal(turn()?.status, 'running')
    assert.equal(controller.turnRunning, true)
    writeFileSync(planFile, '{}')
    assert.equal(controller.send('And this'), true)
    assert.equal(meta().queue.length, 1)
    end('helper')
    await until('the second message ended', () => {
      const { turns } = controller.snapshot()
      return turns.length === 2 && turns[1].status === 'done'
    })
    const [first] = controller.snapshot().turns
    assert.equal(first.status, 'done')
    assert.deepEqual(
      first.items.flatMap((item) => (item.kind === 'subagent' ? [item.status] : [])),
      ['done'],
    )
    assert.deepEqual(steps(), [
      ...['start', 'new', 'before', 'prompt', 'end:helper', 'after'],
      ...['before', 'prompt', 'after'],
    ])
  })

  // Stop reaches it, and holds back what waits.
  await scene({ subagent: {} }, async ({ controller, turn, helper, meta, answered, over }) => {
    await answered()
    controller.send('And this')
    await controller.cancel()
    await over()
    assert.equal(turn()?.status, 'cancelled')
    assert.equal(helper()?.status, 'stopped')
    assert.equal(meta().queuePauseReason, 'stopped')
    assert.deepEqual(steps().slice(-2), ['end:helper', 'after'])
  })

  // So does its own stop button; the message is then done.
  await scene({ subagent: {} }, async ({ controller, turn, helper, answered, over }) => {
    await answered()
    controller.stopSubagent(turn()?.id ?? '', 'helper')
    await over()
    assert.equal(turn()?.status, 'done')
    assert.equal(helper()?.status, 'stopped')
  })

  // It asks something after the answer: the user is asked.
  await scene({ subagent: { asks: true } }, async ({ controller, turn, answered, over }) => {
    let attention = 0
    controller.on('attention', () => attention++)
    await answered()
    const asked = () => turn()?.items.find((item) => item.kind === 'permission')
    await until('it asked', () => asked() !== undefined)
    const question = asked()
    assert.ok(question?.kind === 'permission')
    assert.equal(question.resolved, null)
    assert.equal(question.subagent, 'helper')
    assert.equal(attention, 1)
    controller.respondPermission(turn()?.id ?? '', question.id, 'yes')
    end('helper')
    await over()
    assert.equal(turn()?.status, 'done')
    assert.ok(steps().includes('answer:yes'))
  })

  // It starts one of its own, which works on after it.
  await scene({ subagent: { nested: true } }, async ({ turn, helper, answered, over }) => {
    await answered()
    end('helper')
    await until('the first one ended', () => helper()?.status === 'done')
    assert.equal(helper('nested')?.status, 'running')
    assert.equal(turn()?.status, 'running')
    end('nested')
    await over()
    assert.equal(turn()?.status, 'done')
    assert.equal(helper('nested')?.status, 'done')
    assert.deepEqual(steps().slice(-3), ['end:helper', 'end:nested', 'after'])
  })

  // Handed more work by a later message, it holds that one too, and leaves the first alone.
  await scene({ subagent: {} }, async ({ controller, helper, answered, over }) => {
    await answered()
    end('helper')
    await over()
    await remove(finish(planFile, 'helper'))
    const before = JSON.stringify(controller.snapshot().turns[0])
    await answered()
    assert.equal(helper()?.status, 'running')
    end('helper')
    await over()
    assert.equal(helper()?.status, 'done')
    assert.equal(JSON.stringify(controller.snapshot().turns[0]), before)
  })

  // One the agent only announced may never be said to end: it holds nothing up.
  await scene({ subagent: { quiet: true } }, async ({ controller, turn, helper, over }) => {
    controller.send('Do it with a helper')
    await over()
    assert.equal(turn()?.status, 'done')
    assert.equal(helper()?.status, 'done')
  })

  // The agent's own work failed: the turn fails, once the helper is through.
  await scene({ subagent: {}, fails: true }, async ({ turn, helper, answered, over }) => {
    await answered()
    assert.equal(turn()?.status, 'running')
    end('helper')
    await over()
    assert.equal(turn()?.status, 'error')
    assert.equal(helper()?.status, 'done')
    assert.deepEqual(steps().slice(-2), ['end:helper', 'after'])
  })

  // The agent quits while only the helper works: nothing says that it was done.
  await scene({ subagent: {} }, async ({ turn, helper, meta, answered, over }) => {
    await answered()
    process.kill(agentPid())
    await over()
    assert.equal(turn()?.status, 'error')
    assert.match(turn()?.error ?? '', /stopped unexpectedly/)
    assert.equal(helper()?.status, 'stopped')
    assert.equal(meta().status, 'error')
  })

  // So does Codex itself, and its adapter lives on: that failed too, and the next message works.
  // While others work, one it loses sight of was only closed.
  await scene(
    { subagent: { lost: true, nested: true } },
    async ({ controller, turn, helper, answered, over }) => {
      await answered()
      end('helper')
      await until('one is gone', () => helper()?.status === 'stopped')
      await sleep(50)
      assert.equal(controller.busy, true)
      end('nested')
      await over()
      assert.equal(turn()?.status, 'error')
      assert.match(turn()?.error ?? '', /stopped unexpectedly/)
      assert.equal(helper()?.status, 'stopped')
      writeFileSync(planFile, '{}')
      controller.send('And this')
      await over()
      assert.equal(turn()?.status, 'done')
      assert.equal(steps().filter((step) => step === 'start').length, 1)
    },
  )

  // A new chat stops it, and archives the old one as stopped.
  await scene({ subagent: {} }, async ({ root, controller, answered }) => {
    await answered()
    assert.equal(await controller.reset(), true)
    assert.deepEqual(controller.snapshot().turns, [])
    assert.equal(controller.busy, false)
    const archived = await history.loadArchived(root, (await history.listArchived(root))[0].id)
    assert.deepEqual(
      archived?.turns.map((turn) => turn.status),
      ['cancelled'],
    )
    assert.ok(steps().includes('end:helper'))
  })

  // Closed or quit meanwhile: the message was cut off, and can be picked up again.
  await scene({ subagent: {} }, async ({ controller, file, answered }) => {
    await answered()
    await controller.dispose()
    const [turn] = (await history.loadHistory(file))?.turns ?? []
    assert.equal(turn.status, 'cancelled')
    assert.equal(turn.interrupted, true)
    assert.deepEqual(
      turn.items.map((item) => item.kind === 'subagent' && item.status),
      ['stopped'],
    )
  })

  // Trust taken away meanwhile stops the next message, as it does during any reply.
  await scene({ subagent: {} }, async ({ root, controller, turn, meta, answered, over }) => {
    await answered()
    await untrust(root)
    controller.send('And this')
    end('helper')
    await over()
    const { turns } = controller.snapshot()
    assert.deepEqual(
      turns.map(({ status }) => status),
      ['done', 'cancelled'],
    )
    assert.equal(steps().filter((step) => step === 'prompt').length, 1)
    assert.equal(turn()?.items.at(-1)?.kind, 'notice')
    assert.equal(meta().retryTurnId, turn()?.id)
  })
  console.log('Subagents that outlive the answer passed.')
} finally {
  await cleanUp()
}
process.exit(0)
