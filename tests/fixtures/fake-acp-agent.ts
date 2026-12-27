import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * An ACP agent for tests of when Gui starts one, and of what goes on after it has answered. It
 * logs each step to FAKE_LOG, and does as FAKE_PLAN, a JSON file read as it starts and with each
 * message, says.
 */
export interface FakePlan {
  /** How long it takes to answer `initialize` */
  startMs?: number
  /** Never answers `initialize` */
  hang?: boolean
  /** Exits instead of answering `session/new` */
  crash?: boolean
  /** Has forgotten every earlier session */
  forgets?: boolean
  /**
   * A message starts a subagent ('helper'), which goes on once the agent has answered, until
   * it's cancelled or the test says it's done, with a file named after FAKE_PLAN's (`finish`)
   */
  subagent?: {
    /** It asks for permission first */
    asks?: boolean
    /** It starts one of its own ('nested'), which goes on after it */
    nested?: boolean
    /** The agent only announces it: never says that it works, nor that it's done */
    quiet?: boolean
    /** Codex itself crashes when the test ends its work, and its adapter loses sight of it */
    lost?: boolean
  }
  /** The agent answers a message with an error */
  fails?: boolean
}

/** The file that ends the work of subagent `id`. */
export const finish = (plan: string, id: string) => `${plan}.${id}`

if (import.meta.main) {
  const log = (step: string) =>
    appendFileSync(process.env.FAKE_LOG ?? '', `${step} ${process.pid}\n`)
  const read = () => JSON.parse(readFileSync(process.env.FAKE_PLAN ?? '', 'utf8')) as FakePlan
  let plan = read()
  const write = (message: object) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  /** What each session's cancel, and each question's answer, sets off */
  const cancels = new Map<string, () => void>()
  const answers = new Map<string, () => void>()
  // As codex-acp sends it: how a subagent is doing comes on the session that started it.
  const report = (parent: string, sessionId: string, state?: object) =>
    write({
      method: 'session/update',
      params: {
        sessionId: parent,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId,
          capabilities: { cancel: {} },
          ...(state ? { state } : {}),
        },
      },
    })
  const work = async (parent: string, sessionId: string) => {
    let stopReason: string | null = null
    cancels.set(sessionId, () => {
      stopReason = 'cancelled'
    })
    while (!stopReason) {
      await sleep(10)
      if (existsSync(finish(process.env.FAKE_PLAN ?? '', sessionId))) stopReason ??= 'end_turn'
    }
    log(`end:${sessionId}`)
    const { lost } = plan.subagent ?? {}
    report(parent, sessionId, lost ? { state: 'unknown' } : { state: 'idle', stopReason })
  }
  const help = async (root: string, helper: NonNullable<FakePlan['subagent']>) => {
    if (helper.quiet) return
    if (helper.asks) {
      const answer = new Promise<void>((resolve) => answers.set('ask', resolve))
      write({
        id: 'ask',
        method: 'session/request_permission',
        params: {
          sessionId: 'helper',
          toolCall: { toolCallId: 'write', title: 'Write a file', kind: 'execute' },
          options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
        },
      })
      await answer
    }
    if (helper.nested) report('helper', 'nested', { state: 'running' })
    await work(root, 'helper')
    if (helper.nested) await work('helper', 'nested')
  }
  log('start')
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line) continue
    const { id, method, params, result } = JSON.parse(line)
    if (!method) {
      log(`answer:${result?.outcome?.optionId ?? result?.outcome?.outcome}`)
      answers.get(id)?.()
    } else if (method === 'initialize') {
      if (plan.hang) continue
      await sleep(plan.startMs ?? 0)
      write({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
    } else if (method === 'session/new') {
      if (plan.crash) process.exit(1)
      log('new')
      write({ id, result: { sessionId: `session-${process.pid}` } })
    } else if (method === 'session/load') {
      log(`load:${params.sessionId}`)
      write(
        plan.forgets
          ? { id, error: { code: -32000, message: 'No such session' } }
          : { id, result: {} },
      )
    } else if (method === 'session/prompt') {
      log('prompt')
      plan = read()
      const { subagent } = plan
      if (subagent)
        report(params.sessionId, 'helper', subagent.quiet ? undefined : { state: 'running' })
      write(
        plan.fails
          ? { id, error: { code: -32603, message: 'It broke' } }
          : { id, result: { stopReason: 'end_turn' } },
      )
      if (subagent) void help(params.sessionId, subagent)
    } else if (method === 'session/cancel') {
      log(`cancel:${params.sessionId}`)
      // Cancelling the agent's own session ends what it started, as Codex does.
      const own = cancels.get(params.sessionId)
      for (const cancel of own ? [own] : cancels.values()) cancel()
    } else if (id !== undefined) write({ id, result: {} })
  }
}
