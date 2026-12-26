import type { ThreadMessage } from '@assistant-ui/react'
import { act, render } from '@testing-library/react'
import { expect, it } from 'vitest'

import { requestScrollToBottom } from '@/store/thread-scroll'

import { stubThreadEnvironment, stubThreadViewportSize } from '../test-utils'

import { ScrollHarness, sessionMessages, settleScroll, viewportEl } from './list-session-scroll.fixture'

stubThreadEnvironment()
stubThreadViewportSize()

const CLIENT_H = 600
let scrollHeightValue = 5000

Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => scrollHeightValue })
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => CLIENT_H })

it('holds the view when the reader opens a "Worked for" line at the end, and follows again on their next send', async () => {
  const [prompt, reply] = sessionMessages('fold')
  const call = (id: string) => ({
    type: 'tool-call', toolCallId: id, toolName: 'terminal', args: { command: id }, argsText: '{}', result: { exit_code: 0 }
  })
  const worked = { ...reply!, content: [call('a'), call('b'), { type: 'text', text: 'Build is green.' }] } as unknown as ThreadMessage
  const { container } = render(<ScrollHarness messages={[prompt!, worked]} sessionId="live" sessionKey="fold" />)
  await settleScroll(10)
  const vp = viewportEl(container)
  const pressed = vp.scrollTop

  act(() => container.querySelector<HTMLElement>('[data-slot="aui_turn-work-summary"] button')!.click())
  scrollHeightValue += 900
  await settleScroll(10)
  expect(vp.dataset.following).toBe('false')
  expect(vp.scrollTop).toBe(pressed)

  act(() => requestScrollToBottom('live', 'submit'))
  await settleScroll()
  expect(vp.scrollTop).toBe(scrollHeightValue - CLIENT_H)
})
