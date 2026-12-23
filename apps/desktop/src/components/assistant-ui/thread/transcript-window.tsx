import { createContext, type ReactNode, useContext, useMemo } from 'react'

import type { ChatMessage } from '@/lib/chat-messages'
import { resolveNewChatOwnerRoute } from '@/store/profile'
import type { TranscriptProfileScope } from '@/store/transcript-tail'

export interface TranscriptOwner {
  connectionId: string
  profile: string
  suppressed: boolean
  runtimeId: string | null
  storedId: string | null
  firstSend?: string
}

/** A new draft can paint its first submission before session.create returns.
 * Only that single optimistic row may bridge the otherwise unowned window. */
export function usePaintedOwner(
  owner: TranscriptOwner,
  messages: readonly ChatMessage[],
  primary: boolean
): TranscriptOwner {
  const prompt = messages.length === 1 ? messages[0] : undefined
  const firstSend =
    prompt?.role === 'user' && prompt.rowId === undefined && prompt.id.startsWith('user-') ? prompt.id : undefined

  return useMemo(() => {
    if (!firstSend) {
      return owner
    }

    // Match session.create's destination, not the ambient gateway. A tile
    // already has its own owner and never inherits the primary draft route.
    const draft = primary && !owner.runtimeId && !owner.storedId ? resolveNewChatOwnerRoute() : null

    return {
      ...owner,
      firstSend,
      connectionId: draft?.connectionId ?? owner.connectionId,
      profile: draft?.targetProfile ?? draft?.profile ?? owner.profile
    }
  }, [owner, firstSend, primary])
}

function adoptsDraftPrompt(expected: TranscriptOwner, committed: object): boolean {
  return (
    expected.firstSend !== undefined &&
    'firstSend' in committed &&
    expected.firstSend === committed.firstSend &&
    'runtimeId' in committed &&
    committed.runtimeId === null &&
    'storedId' in committed &&
    committed.storedId === null
  )
}

/** A warm transcript can bind without changing stored id; compression can
 * rotate the stored id without changing runtime. Neither crosses an owner. */
export function matchesTranscriptOwner(expected: TranscriptOwner, committed: unknown): boolean {
  if (expected === committed) {
    return true
  }

  if (
    !committed ||
    typeof committed !== 'object' ||
    !('connectionId' in committed) ||
    committed.connectionId !== expected.connectionId ||
    !('profile' in committed) ||
    committed.profile !== expected.profile ||
    !('suppressed' in committed) ||
    committed.suppressed !== expected.suppressed
  ) {
    return false
  }

  return (
    (expected.runtimeId !== null && 'runtimeId' in committed && committed.runtimeId === expected.runtimeId) ||
    (expected.storedId !== null && 'storedId' in committed && committed.storedId === expected.storedId) ||
    adoptsDraftPrompt(expected, committed)
  )
}

export interface TranscriptWindowValue {
  owner?: TranscriptOwner | null
  readScope?: TranscriptProfileScope
  /** Store holds older messages the runtime window has not materialized. */
  olderAvailable: boolean
  /** Direct row addressing replaces only the display page; null means no jump. */
  revealRow?: (rowId: number, signal: AbortSignal) => Promise<string | null>
  /** Cancel any pending jump and reselect the current live tail. */
  returnToLatest?: () => void
  isHistorical?: boolean
  newerAvailable?: boolean
  /** Selected historical page; live navigation reads the session store. */
  currentMessages?: readonly ChatMessage[]
  /** Pull a page, capturing the reader immediately before the prepend commits.
   * A remote page resolves false on failure; callers can retry without growing
   * an empty render window or holding the reader still during network I/O. */
  expandWindow: (beforePrepend?: () => void) => void | Promise<boolean>
  /** Pull the next newer page for an open historical window. */
  expandNewerWindow?: () => void | Promise<boolean>
}

const DEFAULT_TRANSCRIPT_WINDOW: Required<TranscriptWindowValue> = {
  owner: null,
  readScope: null,
  olderAvailable: false,
  expandWindow: () => {},
  expandNewerWindow: async () => false,
  revealRow: async () => null,
  returnToLatest: () => {},
  isHistorical: false,
  newerAvailable: false,
  currentMessages: []
}

const TranscriptWindowContext = createContext<Required<TranscriptWindowValue>>(DEFAULT_TRANSCRIPT_WINDOW)

export function TranscriptWindowProvider({
  children,
  value
}: {
  children: ReactNode
  value: Pick<TranscriptWindowValue, 'olderAvailable' | 'expandWindow'> & Partial<TranscriptWindowValue>
}) {
  const complete = useMemo(() => ({ ...DEFAULT_TRANSCRIPT_WINDOW, ...value }), [value])

  return <TranscriptWindowContext.Provider value={complete}>{children}</TranscriptWindowContext.Provider>
}

export function useTranscriptWindow(): Required<TranscriptWindowValue> {
  return useContext(TranscriptWindowContext)
}

/**
 * "Show earlier" pages the DOM budget first and only then asks the store for
 * more messages — the DOM page is already-materialized content, so spending it
 * first keeps the click cheap and the store window as small as it can be.
 */
export function resolveShowEarlierAction(hiddenCount: number, olderAvailable: boolean): 'dom' | 'window' | null {
  if (hiddenCount > 0) {
    return 'dom'
  }

  return olderAvailable ? 'window' : null
}

/**
 * Slack (px) within which a reader counts as "at the top edge". Wide enough
 * that a wheel notch landing a few pixels short of 0 still pages; well under
 * the RUN_START_SNAP-style thresholds so a mid-transcript reader never does.
 */
export const TOP_EDGE_PX = 48

/**
 * How many viewports above the fold scrolling up starts paging. The next step
 * then mounts before the reader reaches the edge, so it does not stop the scroll.
 * Each wheel event interrupts that mount: at 2, a fast wheel crossed the lead in
 * about 0.4s while the step needed about 0.6s, and hit the edge.
 */
export const EARLIER_LEAD_VIEWPORTS = 4

export interface ShouldAutoShowEarlierInput {
  action: 'dom' | 'window' | null
  isAtBottom: boolean
  /** Distance (px) from the top that already counts as the edge; defaults to `TOP_EDGE_PX`. */
  leadPx?: number
  loadSettled: boolean
  restorePending: boolean
  scrollTop: number
  /** Present only for `wheel` events; omitted for `scroll`. */
  wheelDeltaY?: number
}

/**
 * Whether reading at the viewport top should page older turns through the
 * same `showEarlier()` path as the button. An unsettled load, a prepend
 * restore still pending, a reader following the bottom, or a mid-transcript
 * scroll must never page on its own — each of those has scrollTop near 0 or
 * changing for reasons that are not "I want to read earlier".
 */
export function shouldAutoShowEarlier({
  action,
  isAtBottom,
  leadPx = TOP_EDGE_PX,
  loadSettled,
  restorePending,
  scrollTop,
  wheelDeltaY
}: ShouldAutoShowEarlierInput): boolean {
  if (action == null || !loadSettled || restorePending || isAtBottom || scrollTop > leadPx) {
    return false
  }

  // A wheel at the clamped top is intent only when it points up.
  return wheelDeltaY === undefined || wheelDeltaY < 0
}

/** Slack (px) within which a historical reader counts as "at the bottom edge". */
export const BOTTOM_EDGE_PX = 48

export interface ShouldAutoShowNewerInput {
  newerAvailable: boolean
  loadSettled: boolean
  restorePending: boolean
  remaining: number
  /** Present only for `wheel` events; omitted for `scroll`. */
  wheelDeltaY?: number
}

/**
 * Whether reading at the bottom of an open historical window should page newer
 * rows in automatically instead of hitting a hard stop.
 */
export function shouldAutoShowNewer({
  newerAvailable,
  loadSettled,
  restorePending,
  remaining,
  wheelDeltaY
}: ShouldAutoShowNewerInput): boolean {
  if (!newerAvailable || !loadSettled || restorePending || remaining > BOTTOM_EDGE_PX) {
    return false
  }

  // A wheel at the clamped bottom is intent only when it points down.
  return wheelDeltaY === undefined || wheelDeltaY > 0
}
