import type { ThreadMessage } from '@assistant-ui/react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { en } from '@/i18n/en'
import { endReplyPause, markReplyPaused } from '@/store/paused-replies'
import { $activeSessionId } from '@/store/session'
import { $shellChoice } from '@/store/shell-variant'
import { $toolDisclosureStates } from '@/store/tool-view'

import {
  assistantMessage,
  stubThreadEnvironment,
  stubThreadViewportSize,
  ThreadRuntime,
  userMessage
} from '../test-utils'
import { Thread } from '../thread'

stubThreadEnvironment()
stubThreadViewportSize()

beforeEach(() => {
  $shellChoice.set(true)
  $activeSessionId.set('sess-activity')
  $toolDisclosureStates.set({})
})
afterEach(() => {
  cleanup()
  $shellChoice.set(null)
  $activeSessionId.set(null)
})

type Part = Record<string, unknown>

const call = (n: number, toolName = 'terminal', result: unknown = { exit_code: 0, output: `out ${n}` }): Part => {
  const args = { command: `step-${n}`, path: `file-${n}.ts` }

  return { args, argsText: JSON.stringify(args), result, toolCallId: `c-${n}`, toolName, type: 'tool-call' }
}

const thought = (n: number): Part => ({ text: `Considering ${n}.`, type: 'reasoning' })
const say = (text: string): Part => ({ text, type: 'text' })
const edit = (n: number) => call(n, 'patch', { inline_diff: '--- a\n+++ b\n+added line', success: true })
const broken = (n: number) => call(n, 'terminal', { error: 'Build failed', exit_code: 2 })

const bubble = (id: string, content: Part[], running = false) =>
  ({
    ...assistantMessage(),
    content,
    id,
    status: running ? { type: 'running' } : { reason: 'stop', type: 'complete' }
  }) as unknown as ThreadMessage

const tree = (...messages: ThreadMessage[]) => (
  <ThreadRuntime messages={[userMessage(), ...messages]}>
    <Thread />
  </ThreadRuntime>
)

/** A finished turn folds whole (`turn-fold.ts`); these are about the lines inside it. */
async function openTurn(container: HTMLElement) {
  await waitFor(() => expect(container.querySelector('[data-turn-fold] button')).not.toBeNull())
  fireEvent.click(container.querySelector('[data-turn-fold] button')!)
}

const LINE = '[data-activity-line]'
const ROWS = `${LINE}, [data-tool-row], [data-slot="aui_thinking-disclosure"], [data-reply-content]`

const seen = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>(ROWS)]
    .filter(el => !el.closest('[data-message-id]')?.querySelector('[data-slot="aui_work-folded-message"]'))
    .map(el =>
      el.matches(LINE)
        ? `line: ${el.textContent}`
        : el.matches('[data-tool-row]')
          ? `row: ${el.textContent?.match(/(?:step|file)-\d+/)?.[0]}`
          : el.matches('[data-reply-content]')
            ? el.textContent
            : 'thought'
    )

/** What one long agentic turn does between two messages to the reader. */
const mixed = [
  thought(0),
  call(1),
  thought(2),
  call(3),
  call(4),
  broken(5),
  thought(6),
  call(7, 'manage_connections'),
  call(8, 'tool_describe'),
  thought(9),
  call(10, 'browser_click'),
  thought(11),
  call(12)
]

describe('work log of the redesigned shell', () => {
  it('folds thoughts, mixed tools and a failure it got past into one line that owns up to the failure', async () => {
    const { container } = render(tree(bubble('a', [say('Starting.'), ...mixed, say('Done.')])))
    await openTurn(container)

    await waitFor(() => expect(seen(container)).toHaveLength(3))
    const [first, line, last] = seen(container)
    expect([first, last]).toEqual(['Starting.', 'Done.'])
    expect(line).toMatch(/ran 5 commands/i)
    expect(line).toMatch(/1 tool call failed/)
  })

  it('raises the count on the same line while the turn runs, with only the current step below it', async () => {
    const { container, rerender } = render(tree(bubble('a', [thought(0), call(1), thought(2), call(3)], true)))

    await waitFor(() => expect(seen(container)).toEqual(['line: Ran 1 command', 'row: step-3']))
    const line = container.querySelector(LINE)

    for (const n of [5, 7, 9]) {
      const done = Array.from({ length: (n + 1) / 2 }, (_, i) => [thought(i * 2), call(i * 2 + 1)]).flat()
      rerender(tree(bubble('a', done, true)))
      await waitFor(() => expect(seen(container)).toEqual([`line: Ran ${(n - 1) / 2} commands`, `row: step-${n}`]))
      expect(container.querySelector(LINE)).toBe(line)
    }
  })

  it('continues one line across the bubbles of a live turn', async () => {
    const { container } = render(
      tree(
        bubble('a', [thought(0), call(1), call(2)]),
        bubble('b', [thought(3), call(4)]),
        bubble('c', [call(5), say('Done.')])
      )
    )

    await waitFor(() => expect(seen(container)).toEqual(['line: Ran 4 commands', 'Done.']))
  })

  it('keeps edits, a failure nothing recovered from, and replies in place', async () => {
    const { container } = render(
      tree(bubble('a', [call(1), thought(2), edit(3), thought(4), call(5), broken(6), thought(7), say('It fails.')]))
    )
    await openTurn(container)

    await waitFor(() => expect(seen(container).at(-1)).toBe('It fails.'))
    expect(seen(container)).toEqual([
      'line: Ran 1 command',
      'row: file-3',
      'line: Ran 1 command',
      'row: step-6',
      'It fails.'
    ])
    expect(container.querySelector('[data-file-edit]')?.textContent).toContain('added line')
  })

  it('keeps a message to another agent in view, and a last command that exited 1', async () => {
    const delivery = call(3, 'terminal', { exit_code: 0, output: 'On it.' })
    delivery.args = { command: 'hermes -p scribe chat -q "Message from Hermes: ready?"' }
    const crashed = call(8, 'terminal', { exit_code: 1, output: 'Traceback: no module' })

    const { container } = render(
      tree(bubble('a', [call(1), call(2), delivery, call(4), call(5), crashed, thought(9), say('It crashed.')]))
    )
    await openTurn(container)

    await waitFor(() => expect(seen(container).at(-1)).toBe('It crashed.'))
    expect(container.querySelectorAll(LINE)).toHaveLength(2)
    expect(container.textContent).toMatch(/scribe/i)
    expect(seen(container)).toContain('row: step-8')
  })

  it('gives the work after a delivery its own line when both follow a reply', async () => {
    const delivery = call(3, 'terminal', { exit_code: 0, output: 'On it.' })
    delivery.args = { command: 'hermes -p scribe chat -q "Message from Hermes: ready?"' }

    const { container } = render(
      tree(bubble('a', [say('Starting.'), call(1), call(2), delivery, call(4), call(5), say('Done.')]))
    )
    await openTurn(container)

    await waitFor(() => expect(container.querySelectorAll(LINE)).toHaveLength(2))
    const second = container.querySelectorAll(LINE)[1]!
    const notice = [...container.querySelectorAll('*')].findLast(
      el => !el.children.length && /scribe/i.test(el.textContent ?? '')
    )!
    expect(notice.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('never folds a call that is still running, even once an edit has ended its stretch', async () => {
    const { result: _, ...slow } = call(2)
    const { container } = render(tree(bubble('a', [call(1), slow, call(3), edit(4), call(5)], true)))

    await waitFor(() => expect(seen(container)).toContain('row: file-4'))
    // The live row's timer ("0s") runs straight on from its title.
    expect(seen(container).some(row => row?.startsWith('row: step-2'))).toBe(true)
  })

  it("keeps an app call's own reply in view when its bubble holds nothing else", async () => {
    const reply = call(2, 'connectors__gmail__search', { said: 'You have two new messages.' })
    const { container } = render(tree(bubble('a', [thought(1), reply]), bubble('b', [call(3), call(4), say('Done.')])))

    await waitFor(() => expect(seen(container).at(-1)).toBe('Done.'))
    const root = container.querySelector('[data-message-id="a"]') ?? container
    expect(root.querySelector('[data-slot="aui_work-folded-message"]')).toBeNull()
    expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(1)
  })

  it('keeps the current thought in view when it follows a finished one directly', async () => {
    const { container } = render(tree(bubble('a', [call(1), call(2), thought(3), thought(4)], true)))

    await waitFor(() => expect(container.querySelector(LINE)).not.toBeNull())
    expect(container.querySelector('[data-slot="aui_thinking-disclosure"]')).not.toBeNull()
  })

  it('says a reply was stopped, or goes on, when all it holds is folded work', async () => {
    const { container, rerender } = render(tree(bubble('a', [call(1), call(3)])))
    const folded = () => container.querySelector('[data-slot="aui_work-folded-message"]')

    await waitFor(() => expect(folded()).not.toBeNull())

    act(() => markReplyPaused('sess-activity'))
    await waitFor(() => expect(container.textContent).toContain(en.assistant.thread.responseContinuing))
    expect(folded()).toBeNull()
    act(() => endReplyPause('sess-activity'))
    await waitFor(() => expect(folded()).not.toBeNull())

    const reply = bubble('a', [call(1), call(3)])
    const stopped = { ...reply, metadata: { ...reply.metadata, custom: { interrupted: true } } } as ThreadMessage
    rerender(tree(stopped))
    await waitFor(() => expect(container.textContent).toContain(en.assistant.thread.responseStopped))
    expect(folded()).toBeNull()
    expect(seen(container)).toEqual(['line: Ran 2 commands'])
  })

  it('keeps a reaction that failed in view beside folded work', async () => {
    const failed = { ...call(5, 'react_to_message', { error: 'No such message' }), isError: true }
    const { container } = render(tree(bubble('a', [call(1), call(3), failed])))

    await waitFor(() => expect(container.querySelector(LINE)?.textContent).toBe('Ran 2 commands'))
    expect(container.querySelector('[data-slot="aui_work-folded-message"]')).toBeNull()
  })

  it('leaves a lone call as its own row', async () => {
    const { container } = render(tree(bubble('a', [call(1), say('Done.')])))

    await waitFor(() => expect(seen(container)).toEqual(['row: step-1', 'Done.']))
  })

  it('does not fold a row away while the reader has it open', async () => {
    const parts = [call(1), call(3), call(5)]
    const { container, rerender } = render(tree(bubble('a', parts, true)))

    await waitFor(() => expect(seen(container)).toEqual(['line: Ran 2 commands', 'row: step-5']))
    fireEvent.click(container.querySelector('[data-tool-row] button[aria-expanded]')!)
    await waitFor(() => expect(container.textContent).toContain('out 5'))
    rerender(tree(bubble('a', [...parts, call(7)], true)))
    await waitFor(() => expect(container.textContent).toContain('Ran 3 commands'))
    expect(container.textContent).toContain('out 5')
    fireEvent.click(container.querySelector(`${LINE} button`)!)
    await waitFor(() => expect(seen(container)).toEqual(['line: Ran 3 commands', 'row: step-7']))
  })

  it('does not open a line in another chat whose provider reused the call ids', async () => {
    const reply = bubble('a', [call(1), call(3), say('Done.')])
    const first = render(tree(reply))

    await waitFor(() => expect(first.container.querySelector(`${LINE} button`)).not.toBeNull())
    fireEvent.click(first.container.querySelector(`${LINE} button`)!)
    await waitFor(() => expect(seen(first.container)).toHaveLength(4))
    first.unmount()

    $activeSessionId.set('sess-other')
    const second = render(tree(reply))
    await waitFor(() => expect(seen(second.container)).toEqual(['line: Ran 2 commands', 'Done.']))
  })

  it('opens onto every step in order, and stays open when stored rows replace the live ones', async () => {
    const parts = [thought(0), call(1), thought(2), call(3), call(4)]
    const { container, rerender } = render(tree(bubble('live', [...parts, say('Done.')])))

    await waitFor(() => expect(container.querySelector(`${LINE} button`)).not.toBeNull())
    fireEvent.click(container.querySelector(`${LINE} button`)!)
    const opened = ['line: Ran 3 commands', 'thought', 'row: step-1', 'thought', 'row: step-3', 'row: step-4', 'Done.']
    await waitFor(() => expect(seen(container)).toEqual(opened))
    rerender(tree(bubble('stored', [...parts, say('Done.')])))
    await waitFor(() => expect(seen(container)).toEqual(opened))
    fireEvent.click(container.querySelector(`${LINE} button`)!)
    await waitFor(() => expect(seen(container)).toEqual(['line: Ran 3 commands', 'Done.']))
  })
})
