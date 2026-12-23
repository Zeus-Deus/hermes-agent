import { AssistantRuntimeProvider, type ThreadMessage, useExternalStoreRuntime } from '@assistant-ui/react'
import { act } from '@testing-library/react'
import { useState } from 'react'
import { expect, vi } from 'vitest'

import { TranscriptWindowProvider, type TranscriptWindowValue } from './transcript-window'

import { Thread } from '.'

const VIEWPORT_SLOT = 'aui_thread-viewport'

export function viewportEl(container: HTMLElement): HTMLElement {
  const el = container.querySelector(`[data-slot="${VIEWPORT_SLOT}"]`) as HTMLElement | null
  expect(el).toBeTruthy()

  return el!
}

export async function settleScroll(ticks = 3) {
  await act(async () => {
    for (let tick = 0; tick < ticks; tick += 1) {
      await new Promise<void>(resolve => window.setTimeout(resolve, 0))
    }
  })
}

/** The animation a recorded `scrollToBottom(...)` call asked for. */
export function requestedAnimation(call: unknown): unknown {
  if (typeof call === 'string') {
    return call
  }

  if (call && typeof call === 'object' && 'animation' in call) {
    return call.animation
  }

  return undefined
}

/** jsdom has no TouchEvent constructor; the edge-paging listener reads `touches`. */
export function dispatchTouchStart(target: HTMLElement) {
  const event = new Event('touchstart', { bubbles: true })
  Object.defineProperty(event, 'touches', { value: [] })
  target.dispatchEvent(event)
}

/**
 * Drive use-stick-to-bottom's per-frame spring deterministically: fake the
 * clock at 60fps and run queued animation frames to completion. Without this a
 * real-time rAF stub advances the spring by a millisecond per tick, which is
 * too slow to assert landing in a unit test.
 */
export function installAnimationClock() {
  const originalRaf = globalThis.requestAnimationFrame
  const originalCancel = globalThis.cancelAnimationFrame
  const frames: FrameRequestCallback[] = []
  let now = performance.now()
  const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now)

  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback)

    return frames.length
  })
  vi.stubGlobal('cancelAnimationFrame', () => {})

  return {
    restore() {
      nowSpy.mockRestore()
      vi.stubGlobal('requestAnimationFrame', originalRaf)
      vi.stubGlobal('cancelAnimationFrame', originalCancel)
    },
    async step(count: number) {
      await act(async () => {
        for (let index = 0; index < count; index += 1) {
          now += 1000 / 60
          const batch = frames.splice(0)

          for (const callback of batch) {
            callback(now)
          }

          // The library chains each frame through a promise; let it queue the
          // next one before the next step.
          const tick = Promise.withResolvers<void>()
          window.setTimeout(tick.resolve, 0)
          await tick.promise
        }
      })
    }
  }
}

export const createdAt = new Date('2026-08-01T00:00:00.000Z')

export function sessionMessages(key: string, turns = 1): ThreadMessage[] {
  return Array.from({ length: turns }, (_, index) => [
    {
      id: `u-${key}-${index}`,
      role: 'user',
      content: [{ type: 'text', text: `message ${index} in ${key}` }],
      attachments: [],
      createdAt,
      metadata: { custom: {} }
    } as ThreadMessage,
    {
      id: `a-${key}-${index}`,
      role: 'assistant',
      content: [{ type: 'text', text: `response ${index} in ${key}` }],
      status: { type: 'complete', reason: 'stop' },
      createdAt,
      metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: {} }
    } as ThreadMessage
  ]).flat()
}

interface ScrollHarnessProps {
  isRunning?: boolean
  messages: ThreadMessage[]
  sessionKey: string | null
  scrollProfile?: string
  sessionId?: string | null
  clampToComposer?: boolean
  window?: TranscriptWindowValue
}

export function ScrollHarness({
  isRunning = false,
  messages,
  sessionKey,
  scrollProfile,
  sessionId,
  window,
  clampToComposer
}: ScrollHarnessProps) {
  const runtime = useExternalStoreRuntime<ThreadMessage>({
    isRunning,
    messages,
    onNew: async () => {}
  })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <TranscriptWindowProvider value={window ?? { olderAvailable: false, expandWindow: () => {} }}>
        <Thread
          clampToComposer={clampToComposer}
          scrollProfile={scrollProfile}
          sessionId={sessionId}
          sessionKey={sessionKey}
        />
      </TranscriptWindowProvider>
    </AssistantRuntimeProvider>
  )
}

export function HistoricalJumpHarness({ onReturnToLatest }: { onReturnToLatest: () => void }) {
  const [historical, setHistorical] = useState(true)
  const messages = useState(() => sessionMessages('historical-jump'))[0]

  return (
    <>
      <button data-testid="history-live" onClick={() => setHistorical(false)} type="button">
        live
      </button>
      <ScrollHarness
        messages={messages}
        sessionKey="historical-jump"
        window={{
          expandWindow: () => {},
          isHistorical: historical,
          olderAvailable: false,
          returnToLatest: () => {
            onReturnToLatest()
          }
        }}
      />
    </>
  )
}
