import { describe, expect, it } from 'vitest'

import { firstPaintStart } from './first-paint-tail'

const call = (toolName: string) => ({ toolName, type: 'tool-call' })
const text = { type: 'text' }

describe('firstPaintStart', () => {
  it('draws everything when the reply cannot fill the window', () => {
    expect(firstPaintStart([call('patch'), call('patch'), text], 900)).toBe(0)
    expect(firstPaintStart([], 900)).toBe(0)
  })

  it('starts near the end of a long run of edits, and always keeps the last part', () => {
    const parts = Array.from({ length: 200 }, () => call('patch'))
    const start = firstPaintStart(parts, 900)

    expect(start).toBeGreaterThan(150)
    expect(start).toBeLessThan(200)
  })

  it('counts a run of calls as the one line it can fold into, so a folded run never leaves the window short', () => {
    const run = Array.from({ length: 300 }, () => call('read_file'))

    expect(firstPaintStart([text, ...run], 900)).toBe(0)
  })
})
