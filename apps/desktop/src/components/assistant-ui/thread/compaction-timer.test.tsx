// "Summarizing thread" names one phase of a turn, so the clock beside it must
// time that phase. A long autonomous turn compacts many times, hours apart; the
// row used to count from the turn's start and read "Summarizing thread 623:45"
// for a summary that had been running for seconds.
import { AssistantRuntimeProvider, type ThreadMessage, useExternalStoreRuntime } from '@assistant-ui/react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { __resetElapsedTimerRegistryForTests } from '@/components/chat/activity-timer'
import { setSessionCompacting } from '@/store/compaction'
import { $activeSessionId, $busy, $messages, $turnStartedAt } from '@/store/session'

import { stubThreadEnvironment, ThreadRuntime, userMessage } from '../test-utils'

import { Thread } from '.'

stubThreadEnvironment()

const createdAt = new Date('2026-05-01T00:00:00.000Z')
const sessionId = 'session-compaction-timer'
const TEN_HOURS_MS = 10 * 60 * 60 * 1000

function assistant(id: string, text: string, running: boolean): ThreadMessage {
  return {
    id,
    role: 'assistant',
    content: [{ type: 'text', text }],
    status: running ? { type: 'running' } : { type: 'complete', reason: 'stop' },
    createdAt,
    metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: {} }
  } as unknown as ThreadMessage
}

const Harness = ({ messages }: { messages: ThreadMessage[] }) => (
  <ThreadRuntime messages={messages}>
    <Thread />
  </ThreadRuntime>
)

// A running runtime whose tail is the user's prompt: the runtime appends the
// optimistic assistant placeholder that carries the pre-first-token row.
const AwaitingFirstToken = ({ messages }: { messages: ThreadMessage[] }) => {
  const runtime = useExternalStoreRuntime<ThreadMessage>({ messages, isRunning: true, onNew: async () => {} })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread />
    </AssistantRuntimeProvider>
  )
}

const turnRow = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('[data-slot="aui_turn-activity"][data-state="active"]')

const shows = (value: string) => screen.queryAllByText((_, node) => node?.textContent === value).length > 0

describe('the Summarizing thread timer times the compaction, not the turn', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    vi.spyOn(globalThis.document, 'hasFocus').mockReturnValue(true)
    __resetElapsedTimerRegistryForTests()
    $activeSessionId.set(sessionId)
    $messages.set([])
    $busy.set(true)
  })

  afterEach(() => {
    cleanup()
    setSessionCompacting(sessionId, false)
    $activeSessionId.set(null)
    $turnStartedAt.set(null)
    $busy.set(false)
    __resetElapsedTimerRegistryForTests()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('counts from the compaction start when it begins hours into a turn', async () => {
    // The turn has been running for ten hours when auto-compaction kicks in.
    $turnStartedAt.set(Date.now() - TEN_HOURS_MS)

    const { container } = render(
      <Harness messages={[userMessage('u1', 'build the thing'), assistant('a1', 'Working on it.', true)]} />
    )

    // The stream goes quiet first, so the quiet mark (12s by the end) and the
    // compaction start (7s) are distinct origins.
    await act(() => vi.advanceTimersByTime(5_000))
    await act(() => setSessionCompacting(sessionId, true))
    await act(() => vi.advanceTimersByTime(7_000))

    const row = turnRow(container)
    expect(row).not.toBeNull()
    expect(row?.getAttribute('aria-label')).toBe('Summarizing thread')
    expect(shows('7s')).toBe(true)
    expect(shows('12s')).toBe(false)
  })

  it('restarts the clock for the next compaction in the same turn', async () => {
    $turnStartedAt.set(Date.now() - TEN_HOURS_MS)

    const { container } = render(
      <Harness messages={[userMessage('u1', 'build the thing'), assistant('a1', 'Working on it.', true)]} />
    )

    await act(() => setSessionCompacting(sessionId, true))
    await act(() => vi.advanceTimersByTime(90_000))
    expect(shows('1:30')).toBe(true)

    // The summary lands, the turn works for an hour, then compacts again.
    await act(() => setSessionCompacting(sessionId, false))
    await act(() => vi.advanceTimersByTime(60 * 60 * 1000))
    await act(() => setSessionCompacting(sessionId, true))
    await act(() => vi.advanceTimersByTime(4_000))

    expect(turnRow(container)?.getAttribute('aria-label')).toBe('Summarizing thread')
    expect(shows('4s')).toBe(true)
  })

  it('keeps counting across a remount, from the same compaction start', async () => {
    $turnStartedAt.set(Date.now() - TEN_HOURS_MS)
    const messages = [userMessage('u1', 'build the thing'), assistant('a1', 'Working on it.', true)]

    const first = render(<Harness messages={messages} />)
    await act(() => setSessionCompacting(sessionId, true))
    await act(() => vi.advanceTimersByTime(20_000))
    expect(shows('20s')).toBe(true)

    // Switching away and back remounts the transcript; the phase's clock is
    // owned by the store, not by whichever component happened to mount.
    first.unmount()
    await act(() => vi.advanceTimersByTime(3_000))
    const { container } = render(<Harness messages={messages} />)
    await act(() => vi.advanceTimersByTime(2_000))

    expect(turnRow(container)?.getAttribute('aria-label')).toBe('Summarizing thread')
    expect(shows('25s')).toBe(true)
  })

  it('times a compaction before the first token from the compaction start too', async () => {
    // Preflight compaction: the user sent, waited a while, then the summary
    // began before any reply. The pre-first-token row names the compaction.
    $turnStartedAt.set(Date.now() - 30_000)

    const { container } = render(<AwaitingFirstToken messages={[userMessage('u1', 'build the thing')]} />)

    await act(() => setSessionCompacting(sessionId, true))
    await act(() => vi.advanceTimersByTime(3_000))

    const row = container.querySelector('[data-slot="aui_response-loading"]')
    expect(row?.getAttribute('aria-label')).toBe('Summarizing thread')
    expect(shows('3s')).toBe(true)
    expect(shows('33s')).toBe(false)
  })
})
