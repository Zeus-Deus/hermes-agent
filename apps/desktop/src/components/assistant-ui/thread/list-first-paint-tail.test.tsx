import { AssistantRuntimeProvider, type ThreadMessage, useExternalStoreRuntime } from '@assistant-ui/react'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { saveThreadScrollPosition } from '@/store/thread-scroll'

import { stubThreadEnvironment, stubThreadViewportSize } from '../test-utils'

import { TranscriptWindowProvider } from './transcript-window'

import { Thread } from '.'

stubThreadEnvironment()
stubThreadViewportSize()

const CLIENT_H = 600
const ROW_H = 150
const edits = (container: ParentNode) => container.querySelectorAll('[data-tool-row]').length
let rowHeight = ROW_H

Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => CLIENT_H })
Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
  configurable: true,
  get(this: HTMLElement) {
    return edits(this) * rowHeight
  }
})

beforeEach(() => {
  window.localStorage.clear()
  rowHeight = ROW_H
})
afterEach(cleanup)

const EDITS = 80

/** One finished reply whose edits are separated by text, so each edit is its own group. */
const reply = (id: string): ThreadMessage =>
  ({
    id,
    role: 'assistant',
    content: Array.from({ length: EDITS }, (_, n) => [
      { type: 'text', text: `note ${n}` },
      {
        type: 'tool-call',
        toolCallId: `${id}-${n}`,
        toolName: 'patch',
        args: { path: `/tmp/${n}.ts` },
        argsText: '{}',
        result: { success: true, diff: `--- a/${n}.ts\n+++ b/${n}.ts\n@@ -1 +1 @@\n-old ${n}\n+new ${n}` }
      }
    ]).flat(),
    status: { type: 'complete', reason: 'stop' },
    createdAt: new Date('2026-08-01T00:00:00.000Z'),
    metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: {} }
  }) as unknown as ThreadMessage

function Harness({ sessionKey }: { sessionKey: string }) {
  const runtime = useExternalStoreRuntime<ThreadMessage>({
    isRunning: false,
    messages: [reply(`reply-${sessionKey}`)],
    onNew: async () => {}
  })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <TranscriptWindowProvider value={{ olderAvailable: false, expandWindow: () => {} }}>
        <Thread sessionKey={sessionKey} />
      </TranscriptWindowProvider>
    </AssistantRuntimeProvider>
  )
}

const settle = () =>
  act(async () => {
    for (let tick = 0; tick < 20; tick += 1) {
      await new Promise<void>(resolve => window.setTimeout(resolve, 0))
    }
  })

describe('first paint of one very long reply', () => {
  it('draws the end of the reply first, then the rest, and stays at the bottom', async () => {
    const { container } = render(<Harness sessionKey="tail" />)
    const first = edits(container)

    expect(first * ROW_H).toBeGreaterThan(CLIENT_H)
    expect(first).toBeLessThan(EDITS / 2)
    expect(container.textContent).toContain(`note ${EDITS - 1}`)

    await settle()
    await waitFor(() => expect(edits(container)).toBe(EDITS))
    const viewport = container.querySelector<HTMLElement>('[data-slot="aui_thread-viewport"]')!
    expect(viewport.scrollTop).toBe(EDITS * ROW_H - CLIENT_H)
  })

  it('draws the whole reply at once when its tail would not fill the window', () => {
    rowHeight = 4
    const { container } = render(<Harness sessionKey="short" />)

    expect(edits(container)).toBe(EDITS)
  })

  it('draws the whole reply at once for a reader returning to a place inside it', () => {
    saveThreadScrollPosition('reading', { fromBottom: 5000, kind: 'offset' })
    const { container } = render(<Harness sessionKey="reading" />)

    expect(edits(container)).toBe(EDITS)
  })
})
