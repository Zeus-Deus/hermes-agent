import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./syntax-diff', () => ({ default: () => <span data-testid="shiki-diff" /> }))

import { FileDiffPanel } from './diff-lines'

const DIFF = ['--- a/file.ts', '+++ b/file.ts', '@@ -1,2 +1,2 @@', ' const a = 1', '-const b = 2', '+const b = 3'].join('\n')

let intersect: (() => void) | null = null
const realObserver = globalThis.IntersectionObserver

beforeEach(() => {
  intersect = null
  globalThis.IntersectionObserver = class {
    constructor(callback: IntersectionObserverCallback) {
      intersect = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never)
    }
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  } as unknown as typeof IntersectionObserver
})

afterEach(() => {
  cleanup()
  globalThis.IntersectionObserver = realObserver
})

describe('compact FileDiffPanel highlights only once it is on screen', () => {
  it('keeps long offscreen edits readable without mounting a box for every line', () => {
    const additions = Array.from({ length: 180 }, (_, i) => `  row[${i}] = value < 2`)
    const diff = ['@@ -1,2 +1,181 @@', '-old', ' context', ...additions.map(line => `+${line}`)].join('\n')
    const { container } = render(<FileDiffPanel diff={diff} path="file.ts" />)

    expect(container.textContent).toContain('old')
    expect(container.textContent).toContain('context')
    expect(container.querySelectorAll('*').length).toBeLessThan(12)
    expect(container.textContent).toContain(additions.join('\n'))
  })

  it('does not replace the reader’s selected text when an edit scrolls into view', async () => {
    const { container } = render(<FileDiffPanel diff={DIFF} path="file.ts" />)
    const doc = container.ownerDocument
    const selection = doc.getSelection()!
    const range = doc.createRange()
    range.selectNodeContents(container.querySelector('[data-slot="file-diff-panel"] > span')!)
    selection.addRange(range)
    expect(selection.toString()).toBe('const a = 1')

    await act(async () => intersect?.())
    expect(selection.toString()).toBe('const a = 1')
    expect(screen.queryByTestId('shiki-diff')).toBeNull()

    await act(async () => {
      selection.removeAllRanges()
      doc.dispatchEvent(new Event('selectionchange'))
    })
    expect(await screen.findByTestId('shiki-diff')).toBeTruthy()
  })

  it('keeps the plain colored rows off screen, then highlights on first intersection', async () => {
    const { container } = render(<FileDiffPanel diff={DIFF} path="file.ts" />)

    await act(() => new Promise(resolve => setTimeout(resolve, 50)))
    expect(screen.queryByTestId('shiki-diff')).toBeNull()
    expect(container.textContent).toContain('const b = 3')

    await act(async () => intersect?.())
    expect(await screen.findByTestId('shiki-diff')).toBeTruthy()
  })
})
