import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type * as RadixUi from 'radix-ui'
import { type ComponentProps, createElement, createRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { RootTooltipProvider, Tip, TIP_DELAY_MS } from './tooltip'

const { rootRenders } = vi.hoisted(() => ({ rootRenders: vi.fn() }))

vi.mock('radix-ui', async importOriginal => {
  const radix = await importOriginal<typeof RadixUi>()

  return {
    ...radix,
    Tooltip: {
      ...radix.Tooltip,
      Root: (props: ComponentProps<typeof radix.Tooltip.Root>) => {
        rootRenders()

        return createElement(radix.Tooltip.Root, props)
      }
    }
  }
})

const bubble = () => screen.queryByRole('tooltip')
const hover = (element: HTMLElement) => fireEvent.pointerMove(element, { pointerType: 'mouse' })

const wait = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  rootRenders.mockClear()
})

it('runs no tooltip machinery until the trigger is pointed at or focused', () => {
  render(
    <RootTooltipProvider>
      {Array.from({ length: 20 }, (_, index) => (
        <Tip key={index} label={`Tip ${index}`}>
          <button>{index}</button>
        </Tip>
      ))}
    </RootTooltipProvider>
  )

  // A chat holds hundreds of these and opens one at a time.
  expect(rootRenders).not.toHaveBeenCalled()
  const trigger = screen.getByText('3')
  expect(trigger.dataset.slot).toBe('tooltip-trigger')
  expect(trigger.dataset.state).toBe('closed')
})

it('opens on hover without replacing, re-parenting or blurring the trigger', () => {
  const ref = createRef<HTMLButtonElement>()

  render(
    <RootTooltipProvider>
      <Tip label="Details">
        <button ref={ref}>Trigger</button>
      </Tip>
    </RootTooltipProvider>
  )

  const trigger = screen.getByText('Trigger')
  const parent = trigger.parentElement
  // A mouse user's focus: it must survive, and must not open the tip by itself.
  fireEvent.pointerDown(trigger)
  fireEvent.pointerUp(trigger)
  act(() => trigger.focus())

  hover(trigger)
  expect(bubble()).toBeNull()
  wait(TIP_DELAY_MS)

  expect(bubble()?.textContent).toContain('Details')
  expect(screen.getByText('Trigger')).toBe(trigger)
  expect(trigger.parentElement).toBe(parent)
  expect(ref.current).toBe(trigger)
  // eslint-disable-next-line no-restricted-globals -- focus lives on the live document
  expect(document.activeElement).toBe(trigger)
  expect(trigger.dataset.state).toBe('delayed-open')
  expect(trigger.getAttribute('aria-describedby')).toBe(bubble()?.id)

  fireEvent.pointerLeave(trigger)
  expect(bubble()).toBeNull()
  expect(trigger.dataset.state).toBe('closed')
  expect(trigger.hasAttribute('aria-describedby')).toBe(false)
})

it('does not open when the pointer left before the delay', () => {
  render(
    <RootTooltipProvider>
      <Tip label="Details">
        <button>Trigger</button>
      </Tip>
    </RootTooltipProvider>
  )

  const trigger = screen.getByText('Trigger')
  hover(trigger)
  fireEvent.pointerLeave(trigger)
  wait(TIP_DELAY_MS * 2)

  expect(bubble()).toBeNull()
})

it('keeps the shared warm window: the next tip opens at once', () => {
  render(
    <RootTooltipProvider>
      <Tip label="First tip">
        <button>One</button>
      </Tip>
      <Tip label="Second tip">
        <button>Two</button>
      </Tip>
    </RootTooltipProvider>
  )

  hover(screen.getByText('One'))
  wait(TIP_DELAY_MS)
  fireEvent.pointerLeave(screen.getByText('One'))
  hover(screen.getByText('Two'))

  expect(bubble()?.textContent).toContain('Second tip')
})

it('ignores touch, and runs the child\'s own handlers first', () => {
  const calls: string[] = []

  render(
    <RootTooltipProvider>
      <Tip label="Details">
        <button onClick={() => calls.push('click')} onPointerMove={event => event.preventDefault()}>
          Trigger
        </button>
      </Tip>
    </RootTooltipProvider>
  )

  const trigger = screen.getByText('Trigger')
  fireEvent.pointerMove(trigger, { pointerType: 'touch' })
  // The child vetoed the hover, as Radix's own composed handlers allow.
  hover(trigger)
  wait(TIP_DELAY_MS * 2)
  expect(bubble()).toBeNull()

  fireEvent.click(trigger)
  expect(calls).toEqual(['click'])
})

it('honours a controlled open state from the first render, and reports hover through onOpenChange', () => {
  const onOpenChange = vi.fn()

  const tip = (open: boolean) => (
    <RootTooltipProvider>
      <Tip label="Details" onOpenChange={onOpenChange} open={open}>
        <button>Trigger</button>
      </Tip>
    </RootTooltipProvider>
  )

  const view = render(tip(true))
  expect(bubble()?.textContent).toContain('Details')

  view.rerender(tip(false))
  expect(bubble()).toBeNull()

  hover(screen.getByText('Trigger'))
  wait(TIP_DELAY_MS)
  expect(onOpenChange).toHaveBeenLastCalledWith(true)
  expect(bubble()).toBeNull()
})

it('follows a trigger element that is replaced while its tip is in use', () => {
  const tip = (version: string) => (
    <RootTooltipProvider>
      <Tip label="Details">
        <button key={version}>{version}</button>
      </Tip>
    </RootTooltipProvider>
  )

  const view = render(tip('old'))
  hover(screen.getByText('old'))
  wait(TIP_DELAY_MS)
  fireEvent.pointerLeave(screen.getByText('old'))

  view.rerender(tip('new'))
  hover(screen.getByText('new'))
  wait(TIP_DELAY_MS)

  expect(screen.getByText('new').getAttribute('aria-describedby')).toBe(bubble()?.id)
})

it('opens a tip nested inside a disabled one, on every hover', () => {
  render(
    <RootTooltipProvider>
      <Tip disabled label="Why it is held">
        <span>
          <Tip label="Collapse">
            <button>Arrow</button>
          </Tip>
        </span>
      </Tip>
    </RootTooltipProvider>
  )

  const trigger = screen.getByText('Arrow')

  for (let round = 0; round < 3; round++) {
    hover(trigger)
    wait(TIP_DELAY_MS)
    expect(bubble()?.textContent).toContain('Collapse')

    fireEvent.pointerLeave(trigger)
    wait(1000)
    expect(bubble()).toBeNull()
  }
})
