import { expect, mock, test } from 'bun:test'
import { FeedbackTracker } from '../src/main/pick-selection'
import type { ProjectTab as Tab } from '../src/main/tab'
import { MAX_FEEDBACK_MESSAGE } from '../src/shared/bounded'
import type { Picked } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

mock.module('electron', () => ELECTRON_EXPORTS)
const { ProjectTab } = await import('../src/main/tab')

/** A local tab with real feedback requests, without the Electron views. */
function opening() {
  const meta = {
    selection: [
      { id: 'a', selector: 'h1', note: 'Keep' },
      { id: 'b', selector: 'p' },
    ] as Picked[],
    feedbackRequest: undefined as string | undefined,
  }
  const chat = {
    meta,
    setFeedbackRequest: (id?: string) => {
      meta.feedbackRequest = id
    },
    setSelection: (picks: Picked[]) => {
      meta.selection = picks
    },
  }
  const tab: Tab = Object.assign(Object.create(ProjectTab.prototype), {
    state: {},
    resources: { chat },
    feedbackWaiters: new Set(),
    feedbackTracker: new FeedbackTracker(),
    picker: { setFeedbackListening() {} },
    syncPhonePicks() {},
  })
  return { tab, meta }
}

test('a composer reply follows exactly one live request on its own tab and the same ordered picks', async () => {
  const { tab, meta } = opening()
  const other = opening()
  const controller = new AbortController()
  const wait = tab.waitForFeedback(controller.signal, 5000)
  const otherWait = other.tab.waitForFeedback(controller.signal, 5000)
  const id = meta.feedbackRequest
  if (!id) throw new Error('Missing feedback request')
  const picks = [...meta.selection]
  const message = 'Like [Selection 1] but smaller'
  expect(other.tab.sendFeedback(id, message, ['a', 'b'])).toBe(false)
  expect(tab.sendFeedback(id, message, ['b', 'a'])).toBe(false)
  expect(tab.sendFeedback(id, message, ['a'])).toBe(false)
  expect(tab.sendFeedback(id, ' '.repeat(3), ['a', 'b'])).toBe(false)
  expect(tab.sendFeedback(id, 'x'.repeat(MAX_FEEDBACK_MESSAGE + 1), ['a', 'b'])).toBe(false)
  const second = new AbortController()
  const duplicate = tab.waitForFeedback(second.signal, 5000)
  expect(meta.feedbackRequest).toBeUndefined()
  expect(tab.sendFeedback(id, message, ['a', 'b'])).toBe(false)
  second.abort()
  expect((await duplicate).status).toBe('timeout')
  expect(meta.selection).toEqual(picks)
  expect(tab.sendFeedback(id, message, ['a', 'b'])).toBe(true)
  expect(await wait).toEqual({ status: 'submitted', picks, cursor: 1, message })
  expect(meta.selection).toEqual([])
  expect(meta.feedbackRequest).toBeUndefined()
  expect(await tab.waitForFeedback(controller.signal, 5000, 0)).toEqual({
    status: 'submitted',
    picks,
    cursor: 1,
  })
  controller.abort()
  expect((await otherWait).status).toBe('timeout')
})

test('a disconnected request cannot queue the draft or send it to the next listener', async () => {
  const { tab, meta } = opening()
  const controller = new AbortController()
  const first = tab.waitForFeedback(controller.signal, 5000)
  const id = meta.feedbackRequest
  if (!id) throw new Error('Missing feedback request')
  controller.abort()
  await first
  expect(tab.sendFeedback(id, 'stale', ['a', 'b'])).toBe(false)
  const next = tab.waitForFeedback(new AbortController().signal, 5000)
  expect(meta.feedbackRequest).toBeTruthy()
  expect(tab.sendFeedback(id, 'stale', ['a', 'b'])).toBe(false)
  expect(meta.selection).toHaveLength(2)
  tab.submitPickFeedback()
  const result = await next
  expect(result.status).toBe('submitted')
  expect(result).not.toHaveProperty('message', 'stale')
})
