import { AssistantRuntimeProvider, type ThreadMessage, useExternalStoreRuntime } from '@assistant-ui/react'
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { $findInPage } from '@/store/find-in-page'

import { stubThreadEnvironment, stubThreadViewportSize } from '../test-utils'

import { BACKFILL_REST_MS } from './use-transcript-backfill'

import { Thread } from '.'

stubThreadEnvironment()
stubThreadViewportSize()

const CLIENT_H = 600
const TURNS = 60
let groupHeight = 400
const groups = () => window.document.querySelectorAll('[data-slot="aui_message-group"]').length

Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
  configurable: true,
  get: () => CLIENT_H + groups() * groupHeight
})
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => CLIENT_H })

beforeEach(() => {
  window.localStorage.clear()
  groupHeight = 400
})

const closedFind = $findInPage.get()
afterEach(() => $findInPage.set(closedFind))

const pause = (ms: number) => act(() => new Promise<void>(resolve => window.setTimeout(resolve, ms)))
const createdAt = new Date('2026-08-01T00:00:00.000Z')
const text = 'x'.repeat(2500)

const messages = Array.from({ length: TURNS }, (_, index) => [
  {
    id: `u-${index}`,
    role: 'user',
    content: [{ type: 'text', text }],
    attachments: [],
    createdAt,
    metadata: { custom: {} }
  } as ThreadMessage,
  {
    id: `a-${index}`,
    role: 'assistant',
    content: [{ type: 'text', text }],
    status: { type: 'complete', reason: 'stop' },
    createdAt,
    metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: {} }
  } as ThreadMessage
]).flat()

function Chat() {
  const runtime = useExternalStoreRuntime<ThreadMessage>({ isRunning: false, messages, onNew: async () => {} })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread sessionKey="rest" />
    </AssistantRuntimeProvider>
  )
}

it('mounts a few screens on open and the rest of the page once the reader pauses', async () => {
  render(<Chat />)
  await pause(300)
  const near = groups()

  // Enough to scroll through, and well short of the page.
  expect(CLIENT_H + near * groupHeight).toBeGreaterThanOrEqual(CLIENT_H * 4)

  await pause(BACKFILL_REST_MS * 2 + 600)
  expect(groups()).toBeGreaterThan(near * 2)
})

it('keeps waiting while the reader is typing', async () => {
  render(<Chat />)
  await pause(300)
  const near = groups()

  for (let elapsed = 0; elapsed < BACKFILL_REST_MS * 1.5; elapsed += 300) {
    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' })))
    await pause(300)
  }

  expect(groups()).toBe(near)
})

it('does not wait when the near rows cannot fill a few screens', async () => {
  groupHeight = 20
  render(<Chat />)

  // Input this frequent would hold a waiting page back for good.
  for (let elapsed = 0; elapsed < BACKFILL_REST_MS * 2; elapsed += 300) {
    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' })))
    await pause(300)
  }

  const typing = groups()
  await pause(BACKFILL_REST_MS * 2)
  expect(groups()).toBe(typing)
})

it('mounts the page as soon as find opens, even while the query is typed', async () => {
  render(<Chat />)
  await pause(300)
  const near = groups()
  act(() => $findInPage.set({ ...closedFind, active: true }))

  for (let elapsed = 0; elapsed < BACKFILL_REST_MS * 1.5; elapsed += 300) {
    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' })))
    await pause(300)
  }

  expect(groups()).toBeGreaterThan(near * 2)
})
