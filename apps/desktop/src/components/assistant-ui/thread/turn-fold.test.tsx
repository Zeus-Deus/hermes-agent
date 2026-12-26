import { AssistantRuntimeProvider, type ThreadMessage, useExternalStoreRuntime } from '@assistant-ui/react'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { jumpToReplyTarget } from '@/lib/reply-jump'
import { $findInPage, closeFindBar, openFindBar, setFindQuery } from '@/store/find-in-page'
import { $activeSessionId } from '@/store/session'
import { $shellChoice } from '@/store/shell-variant'
import { $threadJumpButtonVisibleBySession } from '@/store/thread-scroll'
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

const NO_FIND = { active: false, focusRequest: 0, matchCount: 0, matchOrdinal: 0, query: '' }

beforeEach(() => {
  $shellChoice.set(true)
  $activeSessionId.set('sess-fold')
  $toolDisclosureStates.set({})
  $findInPage.set(NO_FIND)
})
afterEach(() => {
  cleanup()
  $shellChoice.set(null)
  $activeSessionId.set(null)
  $threadJumpButtonVisibleBySession.set({})
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

type Part = Record<string, unknown>

const call = (n: number, toolName = 'terminal', result: unknown = { exit_code: 0, output: `out ${n}` }): Part => {
  const args = { command: `step-${n}`, path: `file-${n}.ts` }

  return { args, argsText: JSON.stringify(args), result, toolCallId: `c-${n}`, toolName, type: 'tool-call' }
}

const say = (text: string): Part => ({ text, type: 'text' })
const edit = (n: number) => call(n, 'patch', { inline_diff: '--- a\n+++ b\n+added line', success: true })

const bubble = (id: string, content: Part[], custom: Part = {}, status: Part = { reason: 'stop', type: 'complete' }) =>
  ({
    ...assistantMessage(),
    content,
    id,
    metadata: { ...assistantMessage().metadata, custom },
    status
  }) as unknown as ThreadMessage

const RUNNING = { type: 'running' }
const prompt = (id = 'u') => ({ ...userMessage(), id }) as ThreadMessage

const tree = (...messages: ThreadMessage[]) => (
  <ThreadRuntime messages={messages[0]?.role === 'user' ? messages : [prompt(), ...messages]}>
    <Thread />
  </ThreadRuntime>
)

/** A chat whose gateway is still at work although its last message is settled. */
function Working({ messages }: { messages: ThreadMessage[] }) {
  const runtime = useExternalStoreRuntime<ThreadMessage>({ isRunning: true, messages, onNew: async () => {} })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread />
    </AssistantRuntimeProvider>
  )
}

const wake = (id: string) =>
  ({
    content: [say('Build finished')],
    createdAt: new Date(0),
    id,
    metadata: { custom: { asyncResult: 'All green.', asyncResultKind: 'process' } },
    role: 'system'
  }) as unknown as ThreadMessage

const FOLD = '[data-turn-fold]'
const LINE = '[data-activity-line]'
const ROWS = `${FOLD}, ${LINE}, [data-tool-row], [data-reply-content]`

const seen = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>(ROWS)]
    .filter(el => el.closest('[data-role="user"]') === null)
    .filter(el => !el.closest('[data-message-id]')?.querySelector('[data-slot="aui_work-folded-message"]'))
    .map(el =>
      el.matches(FOLD)
        ? `fold: ${el.textContent}`
        : el.matches(LINE)
          ? `line: ${el.textContent}`
          : el.matches('[data-tool-row]')
            ? `row: ${el.textContent?.match(/(?:step|file)-\d+/)?.[0]}`
            : el.textContent
    )

const toggle = (container: HTMLElement, selector = FOLD) =>
  fireEvent.click(container.querySelector(`${selector} button`)!)

const turn = [say('Checking the logs.'), call(1), call(2), say('Found it.'), call(3), call(4), say('All fixed.')]

const opened = [
  'fold: Worked',
  'Checking the logs.',
  'line: Ran 2 commands',
  'Found it.',
  'line: Ran 2 commands',
  'All fixed.'
]

describe('a finished turn', () => {
  it('is one line and its final message, and opens onto the replies with the steps still closed', async () => {
    const { container } = render(tree(bubble('a', turn)))

    await waitFor(() => expect(seen(container)).toEqual(['fold: Worked', 'All fixed.']))
    toggle(container)
    await waitFor(() => expect(seen(container)).toEqual(opened))
    toggle(container, LINE)
    await waitFor(() => expect(seen(container)).toContain('row: step-1'))
    toggle(container)
    await waitFor(() => expect(seen(container)).toEqual(['fold: Worked', 'All fixed.']))
  })

  it('shows every reply while it runs, folds when it ends, and reads the same from storage', async () => {
    const live = [bubble('a', turn.slice(0, 3), { interim: true }), bubble('b', turn.slice(3, 6), { interim: true })]
    const { container, rerender } = render(tree(...live, bubble('c', [say('All')], {}, RUNNING)))

    await waitFor(() => expect(seen(container)).toContain('Found it.'))
    expect(seen(container)).toContain('Checking the logs.')
    expect(container.querySelector(FOLD)).toBeNull()

    rerender(tree(...live, bubble('c', [say('All fixed.')])))
    await waitFor(() => expect(seen(container)).toEqual(['fold: Worked', 'All fixed.']))
    toggle(container)
    await waitFor(() => expect(seen(container)).toEqual(opened))

    rerender(tree(bubble('stored', turn)))
    await waitFor(() => expect(seen(container)).toEqual(opened))
  })

  it('keeps what the reader must not have to look for', async () => {
    const report = `Full report. ${'Every check passed and here is why. '.repeat(30)}`
    const question = call(3, 'clarify', { responses: [{ answer: 'Staging', question: 'Which target?' }] })
    const crashed = call(6, 'terminal', { error: 'Build failed', exit_code: 2 })
    const child = { goal: 'Check the build', status: 'timeout', summary: 'Ran out of time' }
    const delegated = { ...call(7, 'delegate_task', { results: [child] }), args: { tasks: [{ goal: child.goal }] } }
    const parts = [
      say('Starting.'),
      call(1),
      say('Here it is: [shot.png](#media:shot.png)'),
      question,
      say('Also [the numbers](/workspace/numbers.pdf).'),
      delegated,
      call(8, 'message_agent', { status: 'sent' }),
      say(report),
      call(5),
      crashed,
      say('Done.')
    ]
    const { container } = render(tree(bubble('a', parts)))

    await waitFor(() => expect(container.querySelector(FOLD)).not.toBeNull())
    const text = seen(container)
    expect(text).not.toContain('Starting.')
    expect(text.some(row => row?.startsWith('Here it is'))).toBe(true)
    expect(text.some(row => row?.startsWith('Also'))).toBe(true)
    expect(text.some(row => row?.startsWith('Full report.'))).toBe(true)
    expect(container.textContent).toContain('Which target?')
    expect(container.textContent).toContain('Check the build')
    expect([...container.querySelectorAll('[data-tool-row]')].map(e => e.textContent)).toEqual(['Message Agent', 'Ran step-6'])
    expect(text).toContain('row: step-6')
    expect(text.at(-1)).toBe('Done.')
  })

  it('keeps a background process that failed, though the call asking about it worked', async () => {
    const poll = (exit_code: number, completion_reason = 'exited', status = 'exited') =>
      call(9, 'process_manage', { completion_reason, exit_code, output_preview: 'Build log', status })
    const reloaded = (part: Part) => ({
      ...part,
      args: { calls: [{ arguments: { action: 'poll' }, name: 'process_manage' }] },
      toolName: 'tool_call'
    })
    const rows = async (part: Part) => {
      const { container, unmount } = render(tree(bubble('a', [say('Building.'), call(1), say('Waiting.'), part, say('Done.')])))
      await waitFor(() => expect(container.querySelector(FOLD)).not.toBeNull())
      const shown = container.querySelectorAll('[data-tool-row]').length
      unmount()

      return shown
    }

    expect(await rows(poll(2))).toBe(1)
    expect(await rows(poll(0))).toBe(0)
    expect(await rows(reloaded(poll(2)))).toBe(1)
    expect(await rows(poll(2, 'exited', 'already_exited'))).toBe(1)
    expect(await rows(poll(-15, 'killed'))).toBe(0)
  })

  it.each(['mermaid', 'listing', 'svg'])('keeps a reply that draws a %s card', async language => {
    const card = say(`Here:\n\n\`\`\`${language}\nbody\n\`\`\``)
    const { container } = render(tree(bubble('a', [say('Drawing.'), call(1), card, call(2), say('Done.')])))

    await waitFor(() => expect(container.querySelector(FOLD)).not.toBeNull())
    expect(container.textContent).toContain('Here:')
    expect(container.textContent).not.toContain('Drawing.')
  })

  it('keeps a reply with a link that draws a file card', async () => {
    const card = say('Here: [report.html]( #preview/%2Ftmp%2Freport.html)')
    const { container } = render(tree(bubble('a', [say('Writing.'), call(1), card, call(2), say('Done.')])))

    await waitFor(() => expect(container.querySelector(FOLD)).not.toBeNull())
    expect(container.textContent).toContain('Here:')
    expect(container.textContent).not.toContain('Writing.')
  })

  it('stays open when a line opened while it ran is closed again', async () => {
    const { container, rerender } = render(tree(bubble('a', turn, {}, RUNNING)))
    await waitFor(() => expect(container.querySelector(LINE)).not.toBeNull())
    toggle(container, LINE)
    rerender(tree(bubble('a', turn)))
    await waitFor(() => expect(seen(container)).toContain('row: step-1'))
    toggle(container, LINE)
    await waitFor(() => expect(seen(container)).toEqual(opened))
  })

  it('keeps all of a reply that hands something over', async () => {
    const thought = { text: 'Wait.', type: 'reasoning' }
    const parts = [say('Building.'), call(1), say('Do not'), thought, say('use [this](/tmp/a.zip).'), call(2), say('Done.')]
    const { container } = render(tree(bubble('a', parts)))

    await waitFor(() => expect(container.querySelector(FOLD)).not.toBeNull())
    expect(seen(container)).not.toContain('Building.')
    expect(seen(container)).toContain('Do not')
  })

  it.each([
    ['reasoning', '<think>Nothing to add.</think>'],
    ['citation marks', '\ue200cite\ue202turn0search0\ue201'.repeat(20)],
    ['an empty card', '```mermaid\n\n```'],
    ['a preview nothing draws', '[Preview: report](#preview/%2Ftmp%2Freport.html)']
  ])('does not take %s for a last reply', async (_, unseen) => {
    const parts = [...turn, call(5), say(unseen)]
    const { container } = render(tree(bubble('a', parts), prompt('u2'), bubble('b', [say('Ok.')])))

    await waitFor(() => expect(container.querySelector(FOLD)).not.toBeNull())
    expect(seen(container)).toContain('All fixed.')
  })

  it('keeps a final reply whole when the model thought in the middle of it', async () => {
    const thought = { text: 'Is it safe?', type: 'reasoning' }
    const { container } = render(
      tree(bubble('a', [...turn.slice(0, 6), say('The deployment is '), thought, say('not safe.')]))
    )

    await waitFor(() => expect(seen(container)).toEqual(['fold: Worked', 'The deployment is', 'not safe.']))
  })

  it('says which files changed while their edits are folded away', async () => {
    const { container } = render(tree(bubble('a', [say('Editing.'), edit(1), edit(2), say('Done.')])))

    await waitFor(() => expect(seen(container)).toHaveLength(2))
    expect(container.querySelector(FOLD)?.textContent).toMatch(/2 files changed\+2/)
  })

  it('leaves a turn without an ending as it was: stopped, failed or cut off', async () => {
    const cut = turn.slice(0, 6)

    for (const reply of [
      bubble('a', turn, { interrupted: true }),
      bubble('a', turn, {}, { reason: 'error', type: 'incomplete' }),
      bubble('a', cut)
    ]) {
      const { container, unmount } = render(tree(reply))
      await waitFor(() => expect(seen(container)).toContain('Checking the logs.'))
      expect(container.querySelector(FOLD)).toBeNull()
      unmount()
    }
  })

  it("folds the work before the reader's own correction, with the last reply in view", async () => {
    const { container } = render(tree(prompt(), bubble('a', turn.slice(0, 6)), prompt('u2'), bubble('b', [say('Ok.')])))

    await waitFor(() => expect(seen(container)).toEqual(['fold: Worked', 'Found it.', 'Ok.']))
  })

  it('does not fold a lone line, which already says more', async () => {
    const { container } = render(tree(bubble('a', [call(1), call(2), say('Done.')])))

    await waitFor(() => expect(seen(container)).toEqual(['line: Ran 2 commands', 'Done.']))
  })

  it('stays whole while a message sent mid-turn splits it, and folds both parts when it ends', async () => {
    const above = bubble('a', turn.slice(0, 6), { interim: true })
    const parts = (last: ThreadMessage) => tree(prompt(), above, prompt('u2'), last)
    const { container, rerender } = render(parts(bubble('b', [say('On it.'), call(5)], {}, RUNNING)))

    await waitFor(() => expect(seen(container)).toContain('On it.'))
    expect(container.querySelector(FOLD)).toBeNull()

    rerender(parts(bubble('b', [say('On it.'), call(5), say('All done.')])))
    await waitFor(() => expect(seen(container)).toEqual(['fold: Worked', 'Found it.', 'fold: Worked', 'All done.']))
  })

  it('stays folded when a background result starts another turn', async () => {
    const folded = ['fold: Worked', 'All fixed.']
    const messages = [prompt(), bubble('a', turn)]
    const { container, rerender } = render(<Working messages={messages} />)
    await waitFor(() => expect(seen(container)).toEqual(folded))

    rerender(<Working messages={[...messages, wake('w')]} />)
    await waitFor(() => expect(container.textContent).toContain('Build finished'))
    expect(seen(container)).toEqual(folded)

    rerender(<Working messages={[...messages, wake('w'), bubble('b', [say('Looking.')], {}, RUNNING)]} />)
    await waitFor(() => expect(seen(container)).toEqual([...folded, 'Looking.']))
  })

  it('waits while the reader is scrolled up in it, without touching earlier turns, and closes when asked', async () => {
    const scroll = (up: boolean) => act(() => $threadJumpButtonVisibleBySession.set(up ? { 'sess-fold': true } : {}))
    const later = turn.map(part => (part.toolCallId ? { ...part, toolCallId: `later-${part.toolCallId}` } : part))
    const chat = (status?: Part) => tree(bubble('a', turn), wake('w'), bubble('b', later, {}, status))
    const { container, rerender } = render(chat(RUNNING))
    await waitFor(() => expect(seen(container)).toEqual(['fold: Worked', 'All fixed.', ...opened.slice(1)]))

    scroll(true)
    rerender(chat())
    await waitFor(() => expect(seen(container)).toEqual(['fold: Worked', 'All fixed.', ...opened]))

    // Another turn starting under it does not take it away from them.
    rerender(
      <ThreadRuntime
        messages={[prompt(), bubble('a', turn), wake('w'), bubble('b', later), wake('w2'), bubble('c', [], {}, RUNNING)]}
      >
        <Thread />
      </ThreadRuntime>
    )
    await waitFor(() => expect(seen(container)).toEqual(['fold: Worked', 'All fixed.', ...opened]))

    fireEvent.click(container.querySelectorAll(`${FOLD} button`)[1]!)
    await waitFor(() => expect(seen(container)).toEqual(['fold: Worked', 'All fixed.', 'fold: Worked', 'All fixed.']))
  })

  it('waits for the reader even if the next turn is already running when it ends', async () => {
    const { container, rerender } = render(tree(bubble('a', turn, {}, RUNNING)))
    await waitFor(() => expect(seen(container)).toContain('Found it.'))
    act(() => $threadJumpButtonVisibleBySession.set({ 'sess-fold': true }))

    rerender(tree(bubble('a', turn), wake('w'), bubble('b', [say('Looking.')], {}, RUNNING)))
    await waitFor(() => expect(seen(container)).toEqual([...opened, 'Looking.']))
  })

  it('folds once the reader is back at the end', async () => {
    const { container, rerender } = render(tree(bubble('a', turn, {}, RUNNING)))
    await waitFor(() => expect(seen(container)).toContain('Found it.'))
    act(() => $threadJumpButtonVisibleBySession.set({ 'sess-fold': true }))
    rerender(tree(bubble('a', turn)))
    await waitFor(() => expect(seen(container)).toEqual(opened))

    act(() => $threadJumpButtonVisibleBySession.set({}))
    await waitFor(() => expect(seen(container)).toEqual(['fold: Worked', 'All fixed.']))
  })

  it('opens for a find-in-page match, and stays open on the one the reader stopped at', async () => {
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
    const parts = turn.map(part => (part.text === 'Found it.' ? say('**Found** the `cause`. It is __really__ bold, the snake\\_case name of **API**\\_KEY, not \\*.log.') : part))
    const { container } = render(<div data-chat-surface="">{tree(bubble('a', parts))}</div>)
    await waitFor(() => expect(seen(container)).toHaveLength(2))

    act(openFindBar)
    await act(() => setFindQuery('nowhere'))
    expect(seen(container)).toHaveLength(2)
    await act(() => setFindQuery('found the cause'))
    expect($findInPage.get()).toMatchObject({ matchCount: 1, matchOrdinal: 1 })
    expect(seen(container)).toContain('Found the cause. It is really bold, the snake_case name of API_KEY, not *.log.')

    act(closeFindBar)
    await waitFor(() => expect(seen(container)).toContain('Found the cause. It is really bold, the snake_case name of API_KEY, not *.log.'))

    // Marks that are not on screen do not get in the way of a match.
    for (const words of ['is really bold', 'the snake_case name', 'of API_KEY', 'not *.log']) {
      toggle(container)
      await waitFor(() => expect(seen(container)).toHaveLength(2))
      act(openFindBar)
      await act(() => setFindQuery(words))
      expect(seen(container).length).toBeGreaterThan(2)
      act(closeFindBar)
    }

    // A match that was in view all along leaves the fold as it was.
    toggle(container)
    await waitFor(() => expect(seen(container)).toHaveLength(2))
    act(openFindBar)
    await act(() => setFindQuery('all fixed'))
    act(closeFindBar)
    expect(seen(container)).toHaveLength(2)
  })

  it('opens when words quoted from inside it are jumped to, not for a quote in view', async () => {
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
    const { container } = render(tree(bubble('a', turn)))
    await waitFor(() => expect(seen(container)).toHaveLength(2))

    act(() => void jumpToReplyTarget({ excerpt: 'All fixed.', messageId: 'a' }))
    expect(seen(container)).toHaveLength(2)
    act(() => void jumpToReplyTarget({ excerpt: 'Found it.', messageId: 'a' }))
    await waitFor(() => expect(seen(container)).toEqual(opened))
  })

  it('copies what is in view, with everything said as a second choice', async () => {
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) }
    vi.stubGlobal('navigator', { ...navigator, clipboard })
    const { container } = render(tree(bubble('a', turn)))
    await waitFor(() => expect(container.querySelector('[data-slot="aui_msg-actions"]')).not.toBeNull())
    const actions = within(container.querySelector<HTMLElement>('[data-slot="aui_msg-actions"]')!)

    fireEvent.click(actions.getByRole('button', { name: /^copy$/i }))
    await waitFor(() => expect(clipboard.writeText).toHaveBeenLastCalledWith('All fixed.'))
    fireEvent.click(actions.getByRole('button', { name: /copy full response/i }))
    const whole = 'Checking the logs.\n\nFound it.\n\nAll fixed.'
    await waitFor(() => expect(clipboard.writeText).toHaveBeenLastCalledWith(whole))

    clipboard.writeText.mockClear()
    toggle(container)
    await waitFor(() => expect(seen(container)).toEqual(opened))
    // The button still says "Copied" from the first time.
    fireEvent.click(actions.getByRole('button', { name: /^cop(y|ied)$/i }))
    await waitFor(() => expect(clipboard.writeText).toHaveBeenLastCalledWith(whole))
  })
})
