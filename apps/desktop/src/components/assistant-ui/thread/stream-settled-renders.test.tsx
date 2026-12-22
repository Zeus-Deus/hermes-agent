// Streaming into a long transcript must not re-render the settled history
// (#126486, regression of #69120). A streamed delta replaces only the tail
// ChatMessage; everything upstream of the thread keeps identity for settled
// turns, so the only components allowed to render per chunk are the tail's.
//
// This drives the PRODUCTION transcript pipeline — ChatMessage[] ->
// useRuntimeMessageRepository -> useIncrementalExternalStoreRuntime -> <Thread />
// — and counts renders per message id at two levels: the message root
// (`useMessageReactions`, called once per root render) and the text part
// (`useMessagePartText`, read by every rendered text part).
import type * as assistantUiModule from '@assistant-ui/react'
import { AssistantRuntimeProvider, type ThreadMessage, useAssistantRuntime } from '@assistant-ui/react'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { Profiler } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useRuntimeMessageRepository } from '@/app/chat/runtime-repository'
import type * as messageReactionsModule from '@/components/assistant-ui/thread/use-message-reactions'
import { type ChatMessage, toChatMessages } from '@/lib/chat-messages'
import { useIncrementalExternalStoreRuntime } from '@/lib/incremental-external-store-runtime'
import * as weights from '@/lib/render-weight'
import { $shellChoice } from '@/store/shell-variant'

import {
  assistantMessage,
  stubThreadEnvironment,
  stubThreadViewportSize,
  ThreadRuntime,
  userMessage
} from '../test-utils'

import * as rowKeys from './row-keys'
import * as work from './turn-work-fold'

import { Thread } from '.'

const rootRenders = new Map<string, number>()
const textRenders = new Map<string, number>()

const bump = (map: Map<string, number>, id: string) => map.set(id, (map.get(id) ?? 0) + 1)

vi.mock('@/components/assistant-ui/thread/use-message-reactions', async importActual => {
  const actual = await importActual<typeof messageReactionsModule>()

  return {
    ...actual,
    // Called once per render by each message root (assistant and user).
    useMessageReactions: (messageId: string, role: 'assistant' | 'user') => {
      bump(rootRenders, messageId)

      return actual.useMessageReactions(messageId, role)
    }
  }
})

vi.mock('@assistant-ui/react', async importActual => {
  const actual = await importActual<typeof assistantUiModule>()

  // Every text-part consumer (the part component and the markdown surface
  // under it) reads its text through this hook, so a call is a text-part render.
  function useMessagePartText() {
    const id = actual.useAuiState(s => s.message.id)
    bump(textRenders, id)

    return actual.useMessagePartText()
  }

  return { ...actual, useMessagePartText }
})

stubThreadEnvironment()
stubThreadViewportSize()

beforeEach(() => {
  rootRenders.clear()
  textRenders.clear()
})

afterEach(() => {
  cleanup()
  $shellChoice.set(null)
  vi.restoreAllMocks()
})

const text = (id: string, role: ChatMessage['role'], body: string, pending = false): ChatMessage => ({
  id,
  role,
  parts: [{ type: 'text', text: body }],
  ...(pending ? { pending: true } : {})
})

function Harness({ messages, busy }: { busy: boolean; messages: ChatMessage[] }) {
  const messageRepository = useRuntimeMessageRepository(messages)

  const runtime = useIncrementalExternalStoreRuntime<ThreadMessage>({
    messageRepository,
    isRunning: busy,
    onNew: async () => {}
  })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread />
    </AssistantRuntimeProvider>
  )
}

it('keeps the same reply mounted across a REST page prepend and a gateway resume', async () => {
  const prompt = { role: 'user', content: 'question', timestamp: 10 } as const
  const reply = { role: 'assistant', content: 'first paragraph', timestamp: 10.25 } as const
  const tail = toChatMessages([{ ...prompt, id: 3 }, { ...reply, id: 4 }])
  const { container, rerender } = render(<Harness busy={false} messages={tail} />)
  const original = container.querySelector('[data-role="assistant"]')
  expect(original?.textContent).toContain('first paragraph')

  const full = toChatMessages([
    { ...prompt, id: 1, content: 'older question' },
    { ...reply, id: 2, content: 'older answer' },
    { ...prompt, id: 3 },
    { ...reply, id: 4 }
  ])
  rerender(<Harness busy={false} messages={full} />)
  await waitFor(() => expect(container.textContent).toContain('older answer'))
  expect(container.querySelectorAll('[data-role="assistant"]')[1]).toBe(original)

  const resumed = toChatMessages([
    { ...prompt, row_id: 3 },
    { ...reply, row_id: 4, content: 'first paragraph\n\nfinal paragraph' }
  ])
  rerender(<Harness busy={false} messages={resumed} />)
  await waitFor(() => expect(original?.textContent).toContain('final paragraph'))
  expect(container.querySelector('[data-role="assistant"]')).toBe(original)
})

// PROBE_TURNS=400 turns this into the long-transcript measurement from #126486
// (per-chunk wall time is printed); the default keeps the contract test cheap.
const PROBE = process.env.PROBE_TURNS !== undefined
const HISTORY_TURNS = Number(process.env.PROBE_TURNS ?? 3)
const CHUNKS = 10

function history(): ChatMessage[] {
  const out: ChatMessage[] = []

  for (let turn = 0; turn < HISTORY_TURNS; turn += 1) {
    out.push(text(`u${turn}`, 'user', `question ${turn}`))
    out.push({
      id: `a${turn}`,
      role: 'assistant',
      parts: [
        { type: 'reasoning', text: `thinking ${turn}` },
        {
          type: 'tool-call',
          toolCallId: `call-${turn}`,
          toolName: 'terminal',
          args: { command: 'ls' },
          argsText: '{"command":"ls"}',
          result: 'ok'
        },
        { type: 'text', text: `settled answer ${turn}` }
      ] as ChatMessage['parts']
    })
    // A tool-only follow-up turn: coalesced into its neighbour by the pipeline.
    out.push({
      id: `t${turn}`,
      role: 'assistant',
      parts: [
        {
          type: 'tool-call',
          toolCallId: `call-${turn}-b`,
          toolName: 'terminal',
          args: { command: 'pwd' },
          argsText: '{"command":"pwd"}',
          result: '/'
        }
      ] as ChatMessage['parts']
    })
  }

  return out
}

function sum(map: Map<string, number>, ids: readonly string[]) {
  return ids.reduce((total, id) => total + (map.get(id) ?? 0), 0)
}

describe('streaming into a settled transcript', () => {
  it('never drops the pending response between a send and its first token', async () => {
    const root = globalThis.document.createElement('div')
    globalThis.document.body.append(root)
    const messages = [text('prompt', 'user', 'question')]
    const counts: number[] = []
    const replyCount = () => root.querySelectorAll('[data-role="assistant"]').length
    const view = (rows: ChatMessage[]) => (
      <Profiler id="reply" onRender={() => counts.push(replyCount())}>
        <Harness busy messages={rows} />
      </Profiler>
    )

    const { rerender } = render(view(messages), { container: root })
    await waitFor(() => expect(replyCount()).toBe(1))
    counts.length = 0

    // Dropping the optimistic row for one commit clamps scrollTop to the
    // shorter page. Chrome then delivers a scroll-up after the reply grows.
    rerender(view([...messages, text('actual', 'assistant', 'first token', true)]))
    await waitFor(() => expect(root.textContent).toContain('first token'))
    expect(counts.length).toBeGreaterThan(0)
    expect(counts.filter(count => count !== 1)).toEqual([])
  })

  it.each([false, true])('does not rescan the transcript for composer-only updates, but still sees a replacement (portal: %s)', async portal => {
    $shellChoice.set(portal)
    let runtime!: NonNullable<ReturnType<typeof useAssistantRuntime>>
    function Observe() {
      runtime = useAssistantRuntime()!
      return null
    }

    const identity = vi.spyOn(rowKeys, 'transcriptIdentitySignature')
    const weight = vi.spyOn(weights, 'messagePaintWeight')
    const receipts = vi.spyOn(rowKeys, 'receiptRows')
    const fold = vi.spyOn(work, 'turnWorkRow')
    const prompt = userMessage()
    const surface = (reply: ThreadMessage) => (
      <ThreadRuntime messages={[prompt, reply]}>
        <Observe />
        <Thread />
      </ThreadRuntime>
    )
    const { findByText, rerender } = render(surface(assistantMessage()))
    await findByText('done')
    // Only Classic folds a whole turn; the redesigned shell never computes that fold.
    const scans = portal ? [identity, weight, receipts] : [identity, weight, receipts, fold]
    for (const scan of scans) {
      expect(scan).toHaveBeenCalled()
      scan.mockClear()
    }

    for (const draft of ['a', 'ab', 'abc']) {
      await act(async () => runtime.thread.composer.setText(draft))
    }
    expect(runtime.thread.composer.getState().text).toBe('abc')
    expect(scans.map(scan => scan.mock.calls.length)).toEqual(scans.map(() => 0))

    rerender(surface({ ...assistantMessage(), content: [{ type: 'text', text: 'updated reply' }] }))
    await findByText('updated reply')
    for (const scan of scans) {
      expect(scan).toHaveBeenCalled()
    }
  })

  it('does not re-render settled messages per streamed chunk', async () => {
    const settled = history()
    const settledIds = settled.map(m => m.id)
    const settledAssistantIds = settledIds.filter(id => id.startsWith('a'))
    const prompt = text('u-live', 'user', 'live question')

    let body = 'tok0'
    const stream = () => [...settled, prompt, text('a-live', 'assistant', body, true)]

    const { findByText, rerender } = render(<Harness busy messages={stream()} />)

    await findByText('tok0')

    // Let the render-budget backfill finish mounting older rows, and any async
    // one-shot work (the code plugin swap) re-render them, so the window below
    // measures per-chunk RE-renders only. Settle on the render COUNT, not the
    // mounted-row count: a one-time re-render of a mounted row adds no row.
    const renderTotal = () => sum(rootRenders, [...rootRenders.keys()]) + sum(textRenders, [...textRenders.keys()])

    for (let settle = 0, last = -1; settle < 50 && renderTotal() !== last; settle += 1) {
      last = renderTotal()
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 50))
      })
    }

    const mountedBefore = new Set(rootRenders.keys())

    // Sanity: the counters see the settled rows at all.
    expect(sum(textRenders, settledAssistantIds)).toBeGreaterThan(0)

    const rootBefore = sum(rootRenders, settledIds)
    const textBefore = sum(textRenders, settledIds)
    const liveTextBefore = textRenders.get('a-live') ?? 0

    const t0 = performance.now()

    for (let chunk = 1; chunk <= CHUNKS; chunk += 1) {
      body = `${body} tok${chunk}`
      await act(async () => {
        rerender(<Harness busy messages={stream()} />)
      })
    }

    const elapsed = performance.now() - t0
    await findByText(body)

    if (PROBE) {
      console.info(
        `[probe] turns=${HISTORY_TURNS} ms/chunk=${(elapsed / CHUNKS).toFixed(2)} mountedBefore=${mountedBefore.size} mountedAfter=${rootRenders.size}`
      )
    }

    const settledRootPerChunk = (sum(rootRenders, settledIds) - rootBefore) / CHUNKS
    const settledTextPerChunk = (sum(textRenders, settledIds) - textBefore) / CHUNKS
    const liveTextPerChunk = ((textRenders.get('a-live') ?? 0) - liveTextBefore) / CHUNKS

    // The live tail must actually be streaming, or the zero below is vacuous.
    expect(liveTextPerChunk).toBeGreaterThanOrEqual(1)
    expect(settledRootPerChunk).toBe(0)
    expect(settledTextPerChunk).toBe(0)
  })
})
