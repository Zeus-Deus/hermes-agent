import { AssistantRuntimeProvider, type ThreadMessage, useExternalStoreRuntime } from '@assistant-ui/react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { $activeSessionId } from '@/store/session'
import { $shellChoice } from '@/store/shell-variant'
import { $toolDisclosureStates } from '@/store/tool-view'

import { assistantMessage, stubThreadEnvironment, stubThreadViewportSize } from '../test-utils'

import { TranscriptWindowProvider } from './transcript-window'

import { Thread } from '.'

/**
 * Four things can keep a row of the redesigned transcript off screen: its closed activity line, the
 * window over a long reply's older steps, the first paint's tail, and a page that starts inside the
 * turn. The line decides first; the others only ever see rows it does not hold.
 */

stubThreadEnvironment()
stubThreadViewportSize()

// A transcript taller than its window, so the first paint may keep to its tail.
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 })
Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 6000 })

beforeEach(() => {
  window.localStorage.clear()
  $shellChoice.set(true)
  $activeSessionId.set('sess-paging')
  $toolDisclosureStates.set({})
})
afterEach(() => {
  cleanup()
  $shellChoice.set(null)
  $activeSessionId.set(null)
  $toolDisclosureStates.set({})
})

type Part = Record<string, unknown>

const call = (n: number, toolName = 'terminal', result: unknown = { exit_code: 0, output: `out ${n}` }): Part => {
  const args = { command: `step-${n}`, path: `file-${n}.ts` }

  return { args, argsText: JSON.stringify(args), result, toolCallId: `c-${n}`, toolName, type: 'tool-call' }
}

const thought = (n: number): Part => ({ text: `Considering ${n}.`, type: 'reasoning' })
const say = (text: string): Part => ({ text, type: 'text' })
const edit = (n: number) => call(n, 'patch', { inline_diff: '--- a\n+++ b\n+added line', success: true })
const range = (length: number, from = 0) => Array.from({ length }, (_, index) => from + index)

const bubble = (id: string, content: Part[], running = false) =>
  ({
    ...assistantMessage(),
    content,
    id,
    status: running ? { type: 'running' } : { reason: 'stop', type: 'complete' }
  }) as unknown as ThreadMessage

/** No prompt: the page starts inside the turn. */
function Page({ messages }: { messages: ThreadMessage[] }) {
  const runtime = useExternalStoreRuntime<ThreadMessage>({
    isRunning: messages.at(-1)?.status?.type === 'running',
    messages,
    onNew: async () => {}
  })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <TranscriptWindowProvider value={{ expandWindow: () => {}, olderAvailable: false }}>
        <Thread sessionKey="paging" />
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

const LINE = '[data-activity-line]'
const lines = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(LINE)].map(el => el.textContent)
const toggle = (container: HTMLElement) => fireEvent.click(container.querySelector(`${LINE} button`)!)

/** A finished turn folds whole (`turn-fold.ts`); these are about the lines inside it. */
const openTurn = (container: HTMLElement) => fireEvent.click(container.querySelector('[data-turn-fold] button')!)

const steps = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-tool-row]')].map(row => row.textContent?.match(/(?:step|file)-\d+/)?.[0])

describe('a closed activity line, the older-steps window and the first paint', () => {
  it('draws a long closed line in the first paint, and pages every step it counted once opened', async () => {
    // The stretch opens with a call, so the tool group draws the line and could leave it for the backfill.
    const work = [call(0), ...range(60, 1).flatMap(n => [thought(n), call(n)])]
    const { container } = render(<Page messages={[bubble('a', [say('Starting.'), ...work, say('Done.')])]} />)
    openTurn(container)

    expect(lines(container)).toEqual(['Ran 61 commands'])
    expect(steps(container)).toEqual([])

    await settle()
    expect(lines(container)).toEqual(['Ran 61 commands'])

    toggle(container)
    await waitFor(() => expect(steps(container)).toHaveLength(24))
    const older = () => container.querySelector<HTMLButtonElement>('[data-older-tool-steps]')

    for (let page = 0; older() && page < 5; page += 1) {
      fireEvent.click(older()!)
    }

    expect(older()).toBeNull()
    expect(steps(container)).toEqual(range(61).map(n => `step-${n}`))
    expect(lines(container)).toEqual(['Ran 61 commands'])
  })

  it('pages the steps outside a line the same way whether that line is closed or open', async () => {
    const loose = range(60, 10).flatMap(n => [say(`note ${n}`), call(n)])
    const { container } = render(<Page messages={[bubble('a', [call(0), call(1), ...loose, say('Done.')])]} />)
    openTurn(container)
    const newest = range(24, 46).map(n => `step-${n}`)

    await settle()
    await waitFor(() => expect(lines(container)).toEqual(['Ran 2 commands']))
    await waitFor(() => expect(steps(container)).toEqual(newest))
    expect(container.querySelector('[data-older-tool-steps]')).not.toBeNull()

    toggle(container)
    await settle()
    expect(steps(container)).toEqual(newest)
  })

  it('brings back a line the first paint left above its tail, once, with every edit after it', async () => {
    const edits = range(60, 10).flatMap(n => [say(`note ${n}`), edit(n)])
    const work = [call(0), call(1), call(2)]
    const { container } = render(<Page messages={[bubble('a', [say('Starting.'), ...work, ...edits])]} />)

    expect(steps(container).length).toBeLessThan(30)
    expect(steps(container).at(-1)).toBe('file-69')

    await settle()
    await waitFor(() => expect(steps(container)).toEqual(range(60, 10).map(n => `file-${n}`)))
    expect(lines(container)).toEqual(['Ran 3 commands'])
  })
})

describe('a page that starts inside the turn', () => {
  it('folds its replies into one line, which stays open when an older reply joins it', async () => {
    const newest = [bubble('b', [call(3), thought(4)]), bubble('c', [call(5), say('Done.')])]
    const { container, rerender } = render(<Page messages={newest} />)
    await settle()

    expect(lines(container)).toEqual(['Ran 2 commands'])
    toggle(container)
    await waitFor(() => expect(steps(container)).toEqual(['step-3', 'step-5']))

    rerender(<Page messages={[bubble('a', [call(1), call(2)]), ...newest]} />)
    await waitFor(() => expect(lines(container)).toEqual(['Ran 4 commands']))
    await waitFor(() => expect(steps(container)).toEqual(['step-1', 'step-2', 'step-3', 'step-5']))

    toggle(container)
    await waitFor(() => expect(steps(container)).toEqual([]))
  })

  it('keeps an opened line open when a slow parallel call finishes in front of it', async () => {
    const { result: _, ...slow } = call(1)
    const rest = [call(2), call(3), call(4)]
    const { container, rerender } = render(<Page messages={[bubble('a', [slow, ...rest], true)]} />)
    await settle()

    expect(lines(container)).toEqual(['Ran 2 commands'])
    toggle(container)
    await waitFor(() => expect(steps(container)).toHaveLength(4))

    rerender(<Page messages={[bubble('a', [call(1), ...rest], true)]} />)
    await waitFor(() => expect(lines(container)).toEqual(['Ran 3 commands']))
    expect(steps(container)).toHaveLength(4)
  })
})
