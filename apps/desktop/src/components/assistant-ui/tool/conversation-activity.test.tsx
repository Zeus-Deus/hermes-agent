import type { ThreadMessage } from '@assistant-ui/react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { clearAllPrompts, setApprovalRequest } from '@/store/prompts'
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
  $toolDisclosureStates.set({})
})
afterEach(() => {
  cleanup()
  clearAllPrompts()
  $activeSessionId.set(null)
  $shellChoice.set(null)
  $toolDisclosureStates.set({})
})

/** A finished turn folds whole (`turn-fold.ts`); its replies and lines are inside. */
async function openTurn(container: HTMLElement) {
  await waitFor(() => expect(container.querySelector('[data-turn-fold] button')).not.toBeNull())
  fireEvent.click(container.querySelector('[data-turn-fold] button')!)
}

function command(id: number, result: unknown = { exit_code: 0, output: `output ${id}` }) {
  const args = { command: `build target-${id}` }

  return {
    type: 'tool-call' as const,
    toolName: 'terminal',
    toolCallId: `call-${id}`,
    args,
    argsText: JSON.stringify(args),
    result
  }
}

const run = (count: number) => Array.from({ length: count }, (_, i) => command(i))
const text = (value: string) => ({ type: 'text' as const, text: value })

function transcript(content: unknown[], running = false) {
  const status = running ? { type: 'running' } : { type: 'complete', reason: 'stop' }
  const message = { ...assistantMessage(), content, status } as ThreadMessage

  return (
    <ThreadRuntime messages={[userMessage(), message]}>
      <Thread />
    </ThreadRuntime>
  )
}

it('keeps instructions, questions and the answer of an opened turn outside a paged activity disclosure', async () => {
  const { container } = render(
    transcript([text('Which target?'), text('```sh\nnpm start\n```'), ...run(40), text('Build complete.')])
  )

  await screen.findByText('Build complete.')
  expect(container.textContent).not.toContain('npm start')
  await openTurn(container)
  const header = screen.getByText('Ran 40 commands')
  expect(container.textContent).toContain('Which target?')
  expect(container.textContent).toContain('npm start')
  expect(container.textContent).toContain('Build complete.')
  const rows = () => container.querySelectorAll('[data-tool-row]')
  expect(rows()).toHaveLength(0)
  fireEvent.click(header)
  await waitFor(() => expect(rows()).toHaveLength(24))
  expect(rows()[23]?.textContent).toContain('target-39')
  fireEvent.click(container.querySelector<HTMLButtonElement>('[data-older-tool-steps]')!)
  await waitFor(() => expect(rows()).toHaveLength(40))
  expect(rows()[0]?.textContent).toContain('target-0')
  fireEvent.click(rows()[0]!.querySelector('button[aria-expanded]')!)
  await waitFor(() => expect(rows()[0]?.textContent).toContain('output 0'))
  fireEvent.click(header)
  await waitFor(() => expect(rows()).toHaveLength(0))
})

const failedBuild = { exit_code: 2, output: 'Build failed', error: null }

it('keeps a nonzero exit with output outside successful activity', async () => {
  const { container } = render(transcript([...run(3), command(8, failedBuild), text('Build stopped.')]))

  await screen.findByText('Build stopped.')
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(1)
  expect(container.querySelector('[data-tool-row]')?.textContent).toContain('target-8')
  expect(screen.getByText('Ran 3 commands')).toBeTruthy()
})

it.each([
  ['failure', command(8, { error: 'Build failed' })],
  ['nonzero exit', command(8, failedBuild)],
  ['warning', { ...command(8), result: undefined, completedAt: 123 }]
] as const)('keeps a previous %s visible while a command awaits approval', async (kind, previous) => {
  $activeSessionId.set('sess-1')
  setApprovalRequest({ command: 'build target-9', description: 'Confirm build', sessionId: 'sess-1' })
  const read = { ...command(7), toolName: 'read_file', args: { path: 'example.ts' }, result: { content: 'ok' } }
  const { container } = render(transcript([read, previous, { ...command(9), result: undefined }], true))

  await waitFor(() => expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(3))
  const rows = container.querySelectorAll('[data-tool-row]')
  expect(rows[2]?.closest('[aria-hidden="true"]')).toBeTruthy()
  expect(rows[1]?.textContent).toContain(kind === 'warning' ? 'Result unavailable' : 'target-8')
  expect(rows[1]?.closest('[aria-hidden="true"]')).toBeNull()
})

it('leaves changes and the current operation inline as a run grows, and counts a failure it got past', async () => {
  const patch = {
    ...command(7),
    toolName: 'patch',
    args: { path: 'example.ts' },
    result: { path: 'example.ts', inline_diff: '--- a\n+++ b\n+added line\n-removed line' }
  }
  const failed = command(8, { exit_code: 2 })
  const pending = { ...command(9), result: undefined }
  const content = [...run(4), patch, failed, command(4), command(5), command(6)]
  const { container, rerender } = render(transcript([...content, pending], true))

  await waitFor(() => expect(container.textContent).toContain('target-9'))
  expect(container.querySelectorAll('[data-slot="aui_turn-work-summary"]')).toHaveLength(2)
  expect(container.querySelector('[data-file-edit]')?.textContent).toContain('added line')
  expect(container.textContent).toContain('1 tool call failed')
  expect(container.textContent).toContain('target-9')
  rerender(transcript([...content, command(9), text('Done.')]))
  await waitFor(() => expect(container.textContent).toContain('Done.'))
  await openTurn(container)
  expect(container.querySelector('[data-file-edit]')?.textContent).toContain('added line')
  expect(container.textContent).toContain('1 tool call failed')
  expect(container.textContent).not.toContain('target-9')
})
it('keeps an earlier terminal failure visible in a command-only bubble awaiting approval', async () => {
  $activeSessionId.set('sess-1')
  setApprovalRequest({ command: 'build target-9', description: 'Confirm build', sessionId: 'sess-1' })
  const { container } = render(transcript([command(8, failedBuild), { ...command(9), result: undefined }], true))

  await waitFor(() => expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(2))
  const failure = container.querySelector('[data-tool-row]')!
  expect(failure.textContent).toContain('target-8')
  expect(failure.closest('[data-approval-activity-only], [aria-hidden="true"]')).toBeNull()
})
