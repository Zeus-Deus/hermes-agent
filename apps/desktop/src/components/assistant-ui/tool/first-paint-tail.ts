import { createContext } from 'react'

import { isFileEditTool } from '@/lib/tool-render-class'

/**
 * True for a chat's first paint when it lands at its bottom. A finished reply can be one block of
 * hundreds of tool rows; the first paint then draws the ones that fill the window from the end, and
 * the ones above follow with the transcript's own backfill.
 */
export const FirstPaintTailContext = createContext(false)

/** Marks tool rows a first paint left for the backfill. */
export const FIRST_PAINT_REST = 'data-first-paint-rest'

const LINE_PX = 28
const EDIT_PX = 120

interface Part {
  type: string
  toolName?: string
}

/**
 * Index of the first part a first paint draws; the parts before it should lie above a window
 * `height` px tall. An estimate that leans towards drawing more: a run of calls can fold into one
 * line, so it counts as one. `useFirstPaintTail` checks the result against the real layout.
 */
export function firstPaintStart(parts: readonly Part[], height: number): number {
  let filled = 0
  let inRun = false

  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (filled >= height) {
      return index + 1
    }

    const { toolName = '', type } = parts[index]!
    const edit = type === 'tool-call' && isFileEditTool(toolName)
    const run = type === 'tool-call' && !edit

    filled += edit ? EDIT_PX : run && inRun ? 0 : LINE_PX
    inRun = run
  }

  return 0
}
