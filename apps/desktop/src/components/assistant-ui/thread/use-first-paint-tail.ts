import { type RefObject, useCallback, useLayoutEffect, useMemo, useState } from 'react'

import { getThreadScrollPosition } from '@/store/thread-scroll'

import { FIRST_PAINT_REST } from '../tool/first-paint-tail'

interface FirstPaintTailOptions {
  contentRef: RefObject<HTMLElement | null>
  /** The transcript is at its first-paint budget. */
  firstPaint: boolean
  hasGroups: boolean
  paneVisible: boolean
  scrollRef: RefObject<HTMLElement | null>
  scrollStorageKey: string
  sessionKey: string | null | undefined
}

/**
 * Whether this first paint may draw only the end of a long reply (`FirstPaintTailContext`), and
 * whether it left rows out. Only a chat landing at its bottom starts with its tail: a remembered
 * reading position is measured on the whole reply.
 */
export function useFirstPaintTail({
  contentRef,
  firstPaint,
  hasGroups,
  paneVisible,
  scrollRef,
  scrollStorageKey,
  sessionKey
}: FirstPaintTailOptions) {
  const load = `${scrollStorageKey}\n${sessionKey}\n${hasGroups}`
  const [wholeLoad, setWholeLoad] = useState<string | null>(null)

  const landsAtBottom = useMemo(
    () => hasGroups && (!sessionKey || getThreadScrollPosition(sessionKey, scrollStorageKey)?.kind !== 'offset'),
    [hasGroups, scrollStorageKey, sessionKey]
  )

  const tailOnly = firstPaint && landsAtBottom && wholeLoad !== load
  const leftRows = useCallback(() => Boolean(contentRef.current?.querySelector(`[${FIRST_PAINT_REST}]`)), [contentRef])

  // The tail was chosen from estimated heights. When it does not fill the window, draw the whole
  // reply in this same commit, so a half-empty chat never paints.
  useLayoutEffect(() => {
    const viewport = scrollRef.current

    if (tailOnly && paneVisible && viewport && leftRows() && viewport.scrollHeight <= viewport.clientHeight) {
      setWholeLoad(load)
    }
  }, [leftRows, load, paneVisible, scrollRef, tailOnly])

  return { leftRows, tailOnly }
}
