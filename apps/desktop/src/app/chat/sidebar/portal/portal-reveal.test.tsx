// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { useRevealWhenSelected } from './portal-reveal'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** jsdom has no layout: give the sidebar list and the row the boxes a real 300px-tall list
 *  would have, with the row starting `rowTop` px below the list's top edge. */
function place(list: HTMLElement, row: HTMLElement, rowTop: number) {
  const rect = (top: number, height: number) => ({ top, bottom: top + height, height }) as DOMRect

  list.getBoundingClientRect = () => rect(100, 300)
  row.getBoundingClientRect = () => rect(100 + rowTop - list.scrollTop, 40)
}

function Row({ selected }: { selected: boolean }) {
  const ref = useRevealWhenSelected<HTMLDivElement>(selected)

  return <div data-testid="row" ref={ref} />
}

function Sidebar({ selected }: { selected: boolean }) {
  return (
    <div data-testid="outer" style={{ overflowY: 'auto' }}>
      <div className="portal-section-scroll" data-testid="list" style={{ overflowY: 'auto' }}>
        <Row selected={selected} />
      </div>
    </div>
  )
}

function mount(rowTop: number) {
  // The shared jsdom observer is inert. Deliver the initial layout explicitly,
  // and stop delivering it as soon as the reader takes over scrolling.
  let resize: (() => void) | undefined
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly callback: () => void) {}

      observe(target: Element) {
        if (target === list) {
          resize = this.callback
        }
      }

      disconnect() {
        resize = undefined
      }
    }
  )
  const view = render(<Sidebar selected={false} />)
  const list = view.getByTestId('list')
  place(list, view.getByTestId('row'), rowTop)

  return {
    layout: () => resize?.(),
    list,
    outer: view.getByTestId('outer'),
    select: () => view.rerender(<Sidebar selected />)
  }
}

// HADESK-469: a new agent sorts below the fold, and opening its chat left its selected row there.
it('scrolls only the sidebar list to bring a newly selected row below the fold into view', () => {
  const { layout, list, outer, select } = mount(500)

  select()
  layout()

  // Centred, so the list shrinking a little as the new chat loads cannot hide it again.
  expect(list.scrollTop).toBe(370)
  expect(outer.scrollTop).toBe(0)
})

it('leaves the list where it is when the selected row is already visible', () => {
  const { layout, list, select } = mount(120)

  select()
  layout()

  expect(list.scrollTop).toBe(0)
})

it('waits for the sidebar layout rather than flushing the incoming transcript on agent selection', () => {
  const { layout, list, outer, select } = mount(500)
  const style = vi.spyOn(window, 'getComputedStyle')
  const measure = vi.spyOn(list, 'getBoundingClientRect')

  select()
  expect(style).not.toHaveBeenCalledWith(list)
  expect(measure).not.toHaveBeenCalled()

  layout()
  expect(list.scrollTop).toBe(370)
  expect(outer.scrollTop).toBe(0)

  list.dispatchEvent(new Event('wheel'))
  list.scrollTop = 90
  layout()
  expect(list.scrollTop).toBe(90)
})
