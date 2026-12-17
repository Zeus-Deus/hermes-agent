import { useAuiEvent } from '@assistant-ui/react'
import type { RefObject } from 'react'
import type { ScrollToBottom } from 'use-stick-to-bottom'

/** Near-bottom slack for a run-start snap. Wider than the subpixel epsilon
 *  use-stick-to-bottom uses for resize follow — a follow-up sent a line or two
 *  off the bottom should still track, but a reader in history must not yank. */
export const RUN_START_SNAP_THRESHOLD_PX = 64

export function shouldSnapOnRunStart(remainingPx: number, thresholdPx = RUN_START_SNAP_THRESHOLD_PX): boolean {
  return remainingPx < thresholdPx
}

export function useThreadRunStartSnap(
  restoringReply: () => boolean,
  cancelRestoreRef: RefObject<(() => void) | null>,
  scrollRef: RefObject<HTMLElement | null>,
  scrollToBottomUnlessSelecting: (...args: Parameters<ScrollToBottom>) => unknown
): void {
  useAuiEvent('thread.runStart', () => {
    // Only a visible, populated viewport has a restore owner. A background
    // run or the adapter handoff before the new rows land must not measure
    // the hidden/empty tree or snap it on behalf of the next conversation.
    if (restoringReply() || !cancelRestoreRef.current) {
      return
    }

    cancelRestoreRef.current()
    const el = scrollRef.current

    if (el && shouldSnapOnRunStart(el.scrollHeight - el.scrollTop - el.clientHeight)) {
      scrollToBottomUnlessSelecting('instant')
    }
  })
}
