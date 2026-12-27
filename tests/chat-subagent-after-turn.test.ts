import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

test('a message is at work until the subagents it started are done', async () => {
  const result = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, 'fast', 'chat-subagent-after-turn.ts'),
  ])
  expect(result.stdout).toContain('Subagents that outlive the answer passed.')
  expect(result.stderr).toBe('')
  for (const left of result.stdout.match(/^Left behind: .*/gm) ?? []) console.warn(left)
}, 30_000)
