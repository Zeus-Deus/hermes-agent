// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { $transcriptTailBySessionId, transcriptTailState } from '@/store/transcript-tail'
import { deferred } from '@/test/deferred'
import type { SessionMessage, SessionMessagesResponse } from '@/types/hermes'

import { setApiRequestConnection, setApiRequestProfile } from './client'
import {
  clearLatestSessionMessagesPrefetch,
  getLatestSessionMessages,
  LATEST_SESSION_MESSAGES_LIMIT,
  TOOL_OUTPUT_PREVIEW_CHARS
} from './sessions'

const api = vi.fn()
const owner = { connectionId: 'remote', profile: 'work' }
const open = { handoff: 'consume' } as const
const tool = (id: number): SessionMessage => ({ id, role: 'tool', content: 'result', tool_call_id: `call-${id}` })
const update: SessionMessage = { id: 1, role: 'assistant', content: '', display_commentary: ['Checking the build.'] }
const final: SessionMessage = { id: 146, role: 'assistant', content: 'Done.' }

function page(messages: SessionMessage[], cursor: null | string = 'before'): SessionMessagesResponse {
  return {
    session_id: 'chat',
    profile: 'work',
    messages,
    pagination: {
      order: 'latest',
      limit: LATEST_SESSION_MESSAGES_LIMIT,
      offset: 0,
      returned: messages.length,
      has_more: cursor !== null,
      next_cursor: cursor
    }
  }
}

beforeEach(() => {
  api.mockReset()
  Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: { api } })
  setApiRequestConnection('remote')
  setApiRequestProfile('work')
})

afterEach(() => {
  clearLatestSessionMessagesPrefetch()
  $transcriptTailBySessionId.set({})
  setApiRequestConnection(null)
  setApiRequestProfile(null)
  Reflect.deleteProperty(window, 'hermesDesktop')
})

it('opens past 72 tool pairs and a final answer to earlier public commentary, retaining Show earlier', async () => {
  const pairs = Array.from({ length: 72 }, (_, i): SessionMessage[] => [
    { id: 2 * i + 2, role: 'assistant', content: '', tool_calls: [{ id: `call-${2 * i + 3}` }] },
    tool(2 * i + 3)
  ]).flat()
  const rows = [update, ...pairs, final]
  const newest = page(rows.slice(-LATEST_SESSION_MESSAGES_LIMIT), 'a+/=')
  api.mockResolvedValueOnce(newest).mockResolvedValueOnce(page(rows.slice(0, -LATEST_SESSION_MESSAGES_LIMIT), 'prior'))

  const seed = getLatestSessionMessages('chat', owner, { handoff: 'seed' })
  const result = await getLatestSessionMessages('chat', owner, open)

  expect(await seed).toBe(result)
  expect(result.messages).toHaveLength(rows.length)
  expect(result.messages).toEqual(rows)
  expect(api).toHaveBeenCalledTimes(2)
  expect(api).toHaveBeenLastCalledWith({
    ...owner,
    path: `/api/sessions/chat/messages?profile=work&limit=${LATEST_SESSION_MESSAGES_LIMIT}&order=latest&include_compacted=true&tool_preview_chars=${TOOL_OUTPUT_PREVIEW_CHARS}&before_cursor=a%2B%2F%3D`
  })
  expect(transcriptTailState('chat', owner)).toMatchObject({ nextCursor: 'prior', nextOffset: rows.length })
})

it('keeps going past internal rows, reasoning and silent replies, stopping on a real user', async () => {
  api
    .mockResolvedValueOnce(page([tool(8)]))
    .mockResolvedValueOnce(
      page(
        [
          { id: 3, role: 'user', display_kind: 'internal_notification', content: 'heartbeat' },
          { id: 4, role: 'assistant', display_kind: 'hidden', content: 'held' },
          { id: 5, role: 'assistant', content: '[SILENT]' },
          { id: 6, role: 'assistant', content: 'private', display_content: '', reasoning: 'thinking' },
          { id: 7, role: 'user', content: '[Your active task list was preserved across context compression]\n- item' }
        ],
        'more'
      )
    )
    .mockResolvedValueOnce(page([{ id: 2, role: 'user', content: 'Please run the build.' }], null))

  const result = await getLatestSessionMessages('chat', owner, open)

  expect(result.messages[0].id).toBe(2)
  expect(transcriptTailState('chat', owner)).toMatchObject({ possiblyTruncated: false, nextOffset: 7 })
})

it('leaves normal, passive, refresh and incomplete cursor reads at one page each', async () => {
  const tail = page([tool(9)])
  const partial = { ...tail, pagination: { ...tail.pagination!, has_more: undefined } }
  api
    .mockResolvedValueOnce(page([update, tool(9), final]))
    .mockResolvedValueOnce(partial)
    .mockResolvedValue(tail)
  await getLatestSessionMessages('chat', owner, open)
  await getLatestSessionMessages('chat', owner, open)
  await getLatestSessionMessages('chat', owner, { ...open, passive: true })
  await getLatestSessionMessages('chat', owner)
  await getLatestSessionMessages('chat', owner, { ...open, tailCapture: { capture: vi.fn() } })
  expect(api).toHaveBeenCalledTimes(5)
})

it.each([
  ['another session', { ...page([update], null), session_id: 'different' }],
  ['another profile', { ...page([update], null), profile: 'different' }],
  ['an overlapping page', page([update, tool(9)], null)],
  ['a malformed older row', page([null as unknown as SessionMessage], null)],
  ['a repeated cursor', page([update])],
  ['a missing cursor', { ...page([update]), pagination: { ...page([update]).pagination!, next_cursor: null } }],
  ['a failed request', new Error('unavailable')]
] as const)('keeps the newest page and cursor on %s', async (_, earlier) => {
  const newest = page([tool(9)])
  api.mockResolvedValueOnce(newest)
  if (earlier instanceof Error) {
    api.mockRejectedValueOnce(earlier)
  } else {
    api.mockResolvedValueOnce(earlier)
  }

  expect(await getLatestSessionMessages('chat', owner, open)).toEqual(newest)
  expect(api).toHaveBeenCalledTimes(2)
  expect(transcriptTailState('chat', owner)?.nextCursor).toBe('before')
})

it('bounds a run with only a closing answer and later housekeeping, leaving the next cursor available', async () => {
  api
    .mockResolvedValueOnce(page([tool(9), final, { id: 147, role: 'system', content: 'notice' }]))
    .mockResolvedValueOnce(page([tool(8)], 'eight'))
    .mockResolvedValueOnce(page([tool(7)], 'seven'))
    .mockResolvedValueOnce(page([tool(6)], 'six'))

  const result = await getLatestSessionMessages('chat', owner, open)

  expect(result.messages[0].id).toBe(6)
  expect(api).toHaveBeenCalledTimes(4)
  expect(transcriptTailState('chat', owner)?.nextCursor).toBe('six')
})

it('does not follow a cursor after its ambient connection changes', async () => {
  const pending = deferred<SessionMessagesResponse>()
  api.mockReturnValueOnce(pending.promise)
  const read = getLatestSessionMessages('chat', 'work', open)
  setApiRequestConnection('other')
  pending.resolve(page([tool(9)]))
  await read
  expect(api).toHaveBeenCalledTimes(1)
})

it('does not let a delayed optional page move a refreshed tail boundary', async () => {
  const requested = deferred()
  const pending = deferred<SessionMessagesResponse>()
  api
    .mockResolvedValueOnce(page([tool(9)]))
    .mockImplementationOnce(() => {
      requested.resolve()

      return pending.promise
    })
    .mockResolvedValueOnce(page([final], 'fresh'))
  const read = getLatestSessionMessages('chat', owner, open)
  await Promise.race([requested.promise, read])
  expect(api).toHaveBeenCalledTimes(2)
  await getLatestSessionMessages('chat', owner)
  pending.resolve(page([update], null))
  await read
  expect(transcriptTailState('chat', owner)?.nextCursor).toBe('fresh')
})
