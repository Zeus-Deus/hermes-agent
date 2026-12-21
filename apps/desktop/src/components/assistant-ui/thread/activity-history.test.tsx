import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'

import { chatMessageText, toChatMessages } from '@/lib/chat-messages'
import { toRuntimeMessage } from '@/lib/chat-runtime'

import { stubThreadEnvironment, stubThreadViewportSize, ThreadRuntime } from '../test-utils'
import { Thread } from '../thread'

stubThreadEnvironment()
stubThreadViewportSize()
afterEach(cleanup)

const snapshot = (label: string) =>
  [
    '[Your active task list was preserved across context compression]',
    '- [x] 1. Prepare (completed)',
    `  - [>] 2. ${label} (in_progress)`,
    '[End of preserved task list]'
  ].join('\n')

it('keeps task snapshots addressable and shows their originals under a single disclosure per response', async () => {
  const messages = toChatMessages([
    { role: 'user', content: 'Start', timestamp: 1 },
    { role: 'user', content: snapshot('First'), row_id: 2, timestamp: 2 },
    { role: 'assistant', content: 'First update', timestamp: 3 },
    { role: 'user', content: snapshot('Second'), row_id: 4, timestamp: 4 },
    { role: 'assistant', content: 'Second update', timestamp: 5 },
    { role: 'user', content: 'Continue', timestamp: 6 },
    { role: 'user', content: snapshot('Third'), row_id: 7, timestamp: 7 }
  ])
  expect(messages.filter(m => m.role === 'system').map(m => m.rowId)).toEqual([2, 4, 7])
  const { container } = render(
    <ThreadRuntime messages={messages.map(toRuntimeMessage)}>
      <Thread />
    </ThreadRuntime>
  )

  await screen.findByText('Second update')
  expect(container.textContent).toContain('First update')
  const buttons = container.querySelectorAll<HTMLButtonElement>('[data-task-checkpoint] button')
  expect(buttons).toHaveLength(2)
  expect(container.textContent).not.toContain('preserved across')
  fireEvent.click(buttons[0]!)
  await waitFor(() => expect(container.textContent).toContain(snapshot('First')))
  expect(container.textContent).toContain(snapshot('Second'))
  expect(container.textContent).not.toContain(snapshot('Third'))
})

it.each([
  snapshot('Archive').replace('(completed)', '(pending)'),
  snapshot('Archive').replace('[>]', '[~]').replace('(in_progress)', '(cancelled)')
])('keeps a mismatched or inactive task envelope as user text: %s', content => {
  const messages = toChatMessages([{ role: 'user', content, timestamp: 1 }])

  expect(messages.map(m => m.role)).toEqual(['user'])
  expect(messages.map(chatMessageText)).toEqual([content])
})

it('does not reclassify mixed, quoted, submitted or incomplete prompts or surface private text', () => {
  const body = snapshot('Archive')
  const prompts = [`Before\n${body}`, `${body}\nAfter`, body.slice(0, -1), `> ${body}`, 'A real question']
  const messages = toChatMessages([
    ...prompts.map(content => ({ role: 'user' as const, content, timestamp: 1 })),
    { role: 'user', content: body, display_metadata: JSON.stringify({ submission_id: 'sent' }), timestamp: 2 },
    { role: 'user', content: body, display_kind: 'hidden', timestamp: 3 },
    { role: 'user', content: body, display_metadata: JSON.stringify({ model_only: true }), timestamp: 4 },
    {
      role: 'user',
      content: 'private prompt',
      display_content: 'Visible notice',
      display_kind: 'internal_notification',
      display_metadata: JSON.stringify({ presentation: 'notice' }),
      timestamp: 5
    },
    { role: 'assistant', content: 'Published reply', timestamp: 6 }
  ])
  expect(messages.filter(m => m.role === 'user').map(chatMessageText)).toEqual([...prompts, body])
  expect(messages.filter(m => m.role === 'system').map(chatMessageText)).toEqual(['Visible notice'])
  expect(messages.map(chatMessageText).at(-1)).toBe('Published reply')
})
