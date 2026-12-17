import { act, cleanup, render, waitFor } from '@testing-library/react'
import { useLayoutEffect, useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { type DiffLine, FileDiffPanel } from './diff-lines'
import SyntaxDiff from './syntax-diff'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const LINES: DiffLine[] = [
  { kind: 'remove', text: 'const a = 1' },
  { kind: 'add', text: 'const a = 2' },
  { kind: 'context', text: '' }
]

describe('SyntaxDiff', () => {
  it('keeps unseen code searchable without a row box per line and highlights the scrolled-to end', async () => {
    let reveal: () => void = () => {}
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback) {
          reveal = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never)
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    const lines: DiffLine[] = Array.from({ length: 240 }, (_, i) => ({
      kind: i === 75 ? 'remove' : 'add',
      text: i === 48 || i === 79 ? '' : `const x${i} = ${i}`
    }))
    const text = lines.map(line => line.text).join('\n')
    const { container } = render(<SyntaxDiff language="typescript" lines={lines} />)

    expect(container.textContent).toBe(text)
    expect(container.querySelectorAll('.line').length).toBeLessThan(60)
    expect(container.querySelector('.line')?.firstElementChild).toBeTruthy()

    await act(async () => reveal())
    expect(container.textContent).toBe(text)
    expect(container.querySelectorAll('.line')[75].className).toContain('bg-(--ui-diff-remove-background)')
    expect(Array.from(container.querySelectorAll('.line')).at(-1)?.firstElementChild).toBeTruthy()
  })

  it('renders one tinted, highlighted .line per diff row', () => {
    const { container } = render(<SyntaxDiff language="typescript" lines={LINES} />)
    const rows = container.querySelectorAll('pre.shiki > code > span.line')

    expect(rows).toHaveLength(3)
    expect(rows[0].className).toContain('bg-(--ui-diff-remove-background)')
    expect(rows[1].className).toContain('bg-(--ui-diff-add-background)')
    expect(rows[2].childNodes).toHaveLength(0)
    expect(rows[1].textContent).toBe('const a = 2')
    expect((rows[1].firstElementChild as HTMLElement).style.color).toContain('light-dark(')
  })
})

describe('FileDiffPanel windowed rows', () => {
  it('colors tokens in the file language once the highlighter loads', async () => {
    const diff = '@@ -1,1 +1,1 @@\n-const a = 1\n+const a = 2\n'
    const { container } = render(<FileDiffPanel diff={diff} path="file.ts" showLineNumbers />)

    await waitFor(() => expect(container.querySelector('span[style*="color"]')).not.toBeNull())
    expect(container.textContent).toContain('const a = 2')
  })

  it('never commits the previous diff tokens onto new diff text', async () => {
    const commits: string[] = []

    // Reads the DOM each commit, before passive effects run: what a
    // non-urgent render would paint.
    function Snapshot({ diff }: { diff: string }) {
      const box = useRef<HTMLDivElement>(null)

      useLayoutEffect(() => {
        commits.push(box.current?.textContent ?? '')
      })

      return (
        <div ref={box}>
          <FileDiffPanel diff={diff} path="file.ts" showLineNumbers />
        </div>
      )
    }

    const before = '@@ -1,1 +1,1 @@\n-const a = 1\n+const a = 2\n'
    const after = '@@ -1,1 +1,1 @@\n-let zeta = 8\n+let zeta = 9\n'
    const { container, rerender } = render(<Snapshot diff={before} />)

    await waitFor(() => expect(container.querySelector('span[style*="color"]')).not.toBeNull())
    commits.length = 0
    rerender(<Snapshot diff={after} />)
    await waitFor(() => expect(container.querySelector('span[style*="color"]')).not.toBeNull())

    expect(commits.length).toBeGreaterThan(0)
    expect(commits.filter(text => text.includes('const a'))).toEqual([])
    expect(container.textContent).toContain('let zeta = 9')
  })
})
