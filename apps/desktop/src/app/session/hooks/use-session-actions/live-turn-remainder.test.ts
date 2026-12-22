import { expect, it } from 'vitest'

import { type ChatMessage, chatMessageText, toChatMessages } from '@/lib/chat-messages'
import { upsertToolPart } from '@/lib/chat-messages/tool-parts'
import type { SessionMessage, SessionResumeResult } from '@/types/hermes'

import { mergeLiveAssistantRun } from './live-turn-remainder'
import { reconcilePersistedLiveTurn } from './persisted-live-turn'
import { reconcileAuthoritativeMessages } from './resume-reconcile'
import { preserveEquivalentTranscript } from './utils'

const assistant = (id: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: 'assistant',
  parts: [{ type: 'text', text }],
  ...extra
})

it('publishes a newly hydrated edit preview, but reuses an unchanged preview on the next visit', () => {
  const tool = {
    type: 'tool-call' as const,
    toolCallId: 'edit',
    toolName: 'write_file',
    args: {},
    argsText: '{}',
    result: { bytes_written: 5 }
  }
  const page = (diff?: string) => [
    assistant('a', '', { parts: [{ ...tool, toolResultMetadata: { inline_diff: diff } }] })
  ]
  const preview = page('+notes')

  expect(preserveEquivalentTranscript(page(), preview)).toBe(preview)
  expect(preserveEquivalentTranscript(page('-notes'), preview)).toBe(preview)
  expect(preserveEquivalentTranscript(preview, page('+notes'))).toBe(preview)
})

it('keeps only the live suffix when a warm resume omits inflight but history already has both edits', () => {
  const prompt = 'Update the files'
  const ids = ['edit-a', 'edit-b']
  const pending = { id: 'publish', content: 'Publish', status: 'pending' }
  const active = { id: 'check', content: 'Check the files', status: 'in_progress' }
  // The gateway moves an active task ahead of a pending placeholder in its
  // result, not in the tool arguments saved with this assistant occurrence.
  const args = { todos: [pending, active] }
  const todos = [active, pending]
  const rows: SessionMessage[] = [
    { id: 1, role: 'user', content: prompt },
    {
      id: 2,
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'plan', type: 'function', function: { name: 'todo_list', arguments: JSON.stringify(args) } }]
    },
    { id: 3, role: 'tool', tool_call_id: 'plan', name: 'todo_list', content: JSON.stringify({ todos }) },
    {
      id: 4,
      role: 'assistant',
      content: 'Editing.',
      tool_calls: ids.map(id => ({ id, type: 'function', function: { name: 'write_file', arguments: '{}' } }))
    },
    ...ids.map((id, i) => ({
      id: 5 + i,
      role: 'tool' as const,
      tool_call_id: id,
      name: 'write_file',
      content: '{}',
      display_metadata: { tool_result_metadata: { inline_diff: `+${id}` } }
    }))
  ]
  const edits = ids.map(toolCallId => ({
    type: 'tool-call' as const,
    toolCallId,
    toolName: 'write_file',
    args: {},
    argsText: '{}',
    result: '{}'
  }))
  const tail = assistant('assistant-stream-live', '', {
    pending: true,
    parts: [...edits, { type: 'text', text: 'Still running.' }]
  })
  const user: ChatMessage = { id: 'user-local', role: 'user', parts: [{ type: 'text', text: prompt }] }
  const plan = upsertToolPart(
    [],
    { name: 'todo_list', tool_id: 'plan', args, context: 'Tasks', todos, result: JSON.stringify({ todos }) },
    'complete'
  )
  const previous = [user, assistant('plan', '', { parts: plan }), assistant('assistant-interim', 'Editing.'), tail]
  let next = previous

  for (let visit = 0; visit < 3; visit++) {
    next = reconcileAuthoritativeMessages(rows, next, { session_id: 'runtime' })
    const calls = next.flatMap(message => message.parts.filter(part => part.type === 'tool-call'))
    expect(calls.map(call => call.toolCallId)).toEqual(['plan', ...ids])
    expect(calls.slice(1).map(call => call.toolResultMetadata?.inline_diff)).toEqual(['+edit-a', '+edit-b'])
    expect(next.at(-1)).toMatchObject({ id: tail.id, pending: true, parts: [{ type: 'text', text: 'Still running.' }] })
  }

  // Matching prose and even matching tool ids can belong to a newer turn.
  const newer = [{ ...user, rowId: 10 }, ...previous.slice(1)]
  expect(reconcilePersistedLiveTurn(toChatMessages(rows), newer, rows, { session_id: 'runtime' })).toBeNull()

  // An optimistic prompt does not yet have a row id to disambiguate a retry.
  const otherEdit = { ...edits[0], args: { path: 'other.py' }, argsText: '{"path":"other.py"}' }
  const retry = [...previous.slice(0, -1), { ...tail, parts: [otherEdit, ...tail.parts.slice(1)] }]
  expect(reconcilePersistedLiveTurn(toChatMessages(rows), retry, rows, { session_id: 'runtime' })).toBeNull()
})

it('extends one response across arbitrary chunk cuts without changing its tool or text occurrences', () => {
  const tool = {
    type: 'tool-call' as const,
    toolCallId: 'local-tool',
    toolName: 'read_file',
    args: {},
    argsText: '{}',
    result: 'fixture'
  }

  const remote = [assistant('snapshot', 'Checking.\n\nThe result.', { pending: true })]

  for (let cut = 1; cut < 'The result.'.length; cut++) {
    let local = [
      assistant('live', '', {
        parts: [
          { type: 'text', text: 'Checking.' },
          tool,
          { type: 'text', text: `\n\n${'The result.'.slice(0, cut)}` }
        ],
        pending: true
      })
    ]

    for (let resume = 0; resume < 3; resume++) {
      local = mergeLiveAssistantRun(remote, local)
      expect(local.map(chatMessageText)).toEqual(['Checking.\n\nThe result.'])
      expect(local.flatMap(row => row.parts.filter(part => part.type === 'tool-call'))).toEqual([tool])
      expect(local.map(row => row.id)).toEqual(['live'])
    }
  }

  const sealed = assistant('sealed', '', {
    parts: [{ type: 'text', text: 'The res', completedAt: 10 }]
  })

  const terminal = [assistant('snapshot', 'The result.', { error: 'Connection reset' })]
  const settled = mergeLiveAssistantRun(terminal, [sealed])
  expect(settled.map(chatMessageText)).toEqual(['The result.'])
  expect(mergeLiveAssistantRun(terminal, settled)).toEqual(settled)
  expect(settled[0].parts[0].completedAt).toBe(10)
})

it('settles a matching partial error without discarding richer local parts or distinct failures', () => {
  const tool = { type: 'tool-call' as const, toolCallId: 'local-tool', toolName: 'read_file', args: {}, argsText: '{}' }
  const surface = { layer: 'streaming' as const, code: 'stream_drop', retryable: true }

  const failed = assistant('snapshot', 'The result.', {
    error: 'Connection reset',
    errorSurface: surface,
    pending: false
  })

  const local = assistant('live', '', {
    parts: [tool, { type: 'text', text: 'The result. More local detail.' }],
    pending: true
  })

  let rows = mergeLiveAssistantRun([failed], [local])

  for (let resume = 0; resume < 3; resume++) {
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: local.id,
      parts: local.parts,
      error: failed.error,
      errorSurface: surface,
      pending: false
    })
    rows = mergeLiveAssistantRun([failed], rows)
  }

  const earlier = assistant('earlier-failure', 'A different partial reply', { error: 'Read failed', pending: false })
  rows = mergeLiveAssistantRun([failed], [earlier])
  expect(rows).toEqual([earlier, failed])
  expect(mergeLiveAssistantRun([failed], rows)).toEqual(rows)

  const equalTextDifferentFailure = assistant('another-failure', chatMessageText(failed), {
    error: 'Permission denied'
  })

  expect(mergeLiveAssistantRun([failed], [equalTextDifferentFailure])).toEqual([equalTextDifferentFailure, failed])
  expect(mergeLiveAssistantRun([assistant('distinct', 'Unrelated reply')], [local])).toEqual([
    local,
    assistant('distinct', 'Unrelated reply')
  ])
})

it('pairs only the queue projection, preserving equal corrections and different local queued occurrences', () => {
  const prompt = 'Inspect this file'
  const correction = 'Also inspect its tests'
  const rows: SessionMessage[] = [{ id: 1, role: 'user', content: prompt }]

  const projection: Pick<SessionResumeResult, 'inflight' | 'queued' | 'session_id'> = {
    session_id: 'runtime',
    inflight: { user: prompt, assistant: '', corrections: [correction], correction_offsets: [0], streaming: true },
    queued: { user: correction }
  }

  const reconcile = (previous: ChatMessage[]) =>
    reconcilePersistedLiveTurn(toChatMessages(rows), previous, rows, projection)!

  let current = reconcile([])

  const unrelatedUser: ChatMessage = { id: 'local-user', role: 'user', parts: [{ type: 'text', text: correction }] }

  const oldQueue: ChatMessage = {
    id: 'user-queued-older-runtime',
    role: 'user',
    parts: [{ type: 'text', text: 'A different queued request' }]
  }

  const response = assistant('local-response', 'An unrepresented later reply')
  current.push(unrelatedUser, oldQueue, response)

  for (let resume = 0; resume < 3; resume++) {
    current = reconcile(current)
    expect(current.filter(row => row.role === 'user').map(chatMessageText)).toEqual([
      prompt,
      correction,
      correction,
      correction,
      chatMessageText(oldQueue)
    ])
    expect(current.filter(row => row.id === 'user-queued-runtime')).toHaveLength(1)
    expect(current).toContainEqual(unrelatedUser)
    expect(current).toContainEqual(oldQueue)
    expect(current).toContainEqual(response)
    expect(new Set(current.map(row => row.id)).size).toBe(current.length)
  }
})
it('keeps a steered tool turn anchored across hidden checkpoints and projected user text', () => {
  const prompt = 'Check the branch'
  const correction = 'Check the other branch'
  const progress = 'Reading the files.'
  const projection = {
    session_id: 'runtime',
    inflight: {
      user: prompt, assistant: progress + 'Done.', streaming: true,
      corrections: [correction], correction_offsets: [progress.length]
    }
  }
  const before: SessionMessage[] = [
    { id: 1, role: 'user', content: prompt },
    {
      id: 2, role: 'assistant', content: progress,
      tool_calls: [{ id: 'read', type: 'function', function: { name: 'terminal', arguments: '{}' } }]
    },
    { id: 3, role: 'tool', tool_call_id: 'read', content: 'ok' }
  ]
  const steer: SessionMessage = {
    id: 5, role: 'user', display_kind: 'steer', content: 'provider envelope', display_content: correction
  }
  for (const checkpoint of [undefined, '', '[response interrupted]']) {
    const rows = [...before]
    if (checkpoint !== undefined) {
      rows.push({ id: 4, role: 'assistant', content: checkpoint, display_kind: 'hidden' })
    }
    rows.push(steer)
    const merged = reconcilePersistedLiveTurn(toChatMessages(rows), [], rows, projection)
    expect.soft(merged?.map(chatMessageText)).toEqual([prompt, progress, correction, 'Done.'])
    expect.soft(merged?.at(-1)).toMatchObject({ id: 'assistant-stream-runtime', pending: true })
  }
  // A redirect before any output writes a blank checkpoint and plain user row.
  const blank: SessionMessage = { id: 4, role: 'assistant', content: '', display_kind: 'hidden' }
  const redirect = [...before, blank, { id: 5, role: 'user' as const, content: correction }]
  const resumed = reconcilePersistedLiveTurn(toChatMessages(redirect), [], redirect, projection)
  expect(resumed?.map(chatMessageText)).toEqual([prompt, progress, correction, 'Done.'])

  const hidden: SessionMessage = { id: 4, role: 'assistant', content: '[response interrupted]', display_kind: 'hidden' }
  const nextPrompt: SessionMessage = { id: 5, role: 'user', content: correction }
  const unrelated = [...before, hidden, nextPrompt]
  expect(reconcilePersistedLiveTurn(toChatMessages(unrelated), [], unrelated, projection)).toBeNull()

  const repeated = [...before, blank, { ...nextPrompt, content: prompt }]
  const repeatedProjection = { ...projection, inflight: { ...projection.inflight, corrections: [prompt] } }
  const distinct = reconcilePersistedLiveTurn(toChatMessages(repeated), [], repeated, repeatedProjection)
  expect(distinct?.filter(message => message.role === 'user')).toHaveLength(3)

  const visible: SessionMessage = { id: 4, role: 'assistant', content: 'A finished reply' }
  const separate = [...before, visible, steer]
  expect(reconcilePersistedLiveTurn(toChatMessages(separate), [], separate, projection)).toBeNull()
})
