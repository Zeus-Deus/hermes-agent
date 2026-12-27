import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { hermesApi, type ProfileScope } from '@/api/client'
import { TOOL_OUTPUT_PREVIEW_CHARS } from '@/api/sessions'
import {
  cachedTimelineIndex,
  previousPromptRowId,
  timelineIndexKey,
  windowMarks
} from '@/components/assistant-ui/thread/timeline-index'
import { type ChatMessage, toChatMessages } from '@/lib/chat-messages'
import type { SessionMessagesResponse } from '@/types/hermes'

import {
  createEdgeReader,
  type EdgeWindow,
  historyRoute,
  type HistorySide,
  type HistoryWindowResponse,
  joinEdgeRows,
  rawRowId,
  rowGone
} from './history-edges'
import { mergeNewerTranscriptPage, mergeOlderTranscriptPage } from './transcript-backfill'

export const HISTORY_WINDOW_LIMIT = 120

interface HistoryPage {
  messages: ChatMessage[]
  olderAvailable: boolean
  newerAvailable: boolean
  /** Display rows before this page's first row; how two pages prove they touch. */
  offset: number
  /** Exclusive end display-row offset covered by this window (wire rows, not folded ChatMessages). */
  endOffset: number
  /**
   * Durable id of this window's last display row. A forward offset read starts
   * on it to prove it continues this window (see revealNewer).
   */
  boundaryRowId?: number
  /** The row the backend says this page starts at. */
  anchorRowId?: number
  /** Where the window continues, from a backend that reads on from any row. Without it pages are placed by offset. */
  edge?: Pick<EdgeWindow, 'edges' | 'rows'>
}

export async function fetchHistoryWindow(
  storedId: string,
  rowId: number,
  scope: ProfileScope,
  signal: AbortSignal
): Promise<HistoryPage> {
  signal.throwIfAborted()

  const route = historyRoute(storedId, scope)
  const query = new URLSearchParams({
    row_id: String(rowId),
    limit: String(HISTORY_WINDOW_LIMIT),
    // The position walks the whole chat. A backend that skips it sends the rows to read on from instead.
    counts: 'false',
    tool_preview_chars: String(TOOL_OUTPUT_PREVIEW_CHARS)
  })

  if (route.profile) {
    query.set('profile', route.profile)
  }

  // The Electron REST bridge cannot transfer AbortSignal over IPC. Cancellation
  // below releases the caller immediately and fences the eventual bounded read;
  // it does not pretend to cancel backend I/O or fall back to a full transcript.
  const response = await hermesApi<HistoryWindowResponse>({
    ...route,
    method: 'GET',
    path: `/api/sessions/${encodeURIComponent(storedId)}/messages/around?${query}`
  })

  signal.throwIfAborted()

  if (!Array.isArray(response.messages) || response.messages.length > HISTORY_WINDOW_LIMIT) {
    throw new Error('History response exceeds the bounded page size.')
  }

  const offset = Math.max(0, Number(response.pagination.offset) || 0)
  const returned = Math.max(response.messages.length, Number(response.pagination.returned) || 0)
  const { first_row_id: older, last_row_id: newer } = response.pagination

  return {
    messages: toChatMessages(response.messages),
    olderAvailable: response.pagination.has_older === true,
    newerAvailable: response.pagination.has_newer === true,
    offset,
    endOffset: offset + returned,
    boundaryRowId: rawRowId(response.messages.at(-1)),
    anchorRowId: response.pagination.row_id,
    ...(older != null && newer != null ? { edge: { edges: { newer, older }, rows: response.messages } } : {})
  }
}

/**
 * The page of the prompt mark `rowId`, which precedes a window starting at `anchor`. The index keeps a prompt's old
 * mark for a while after compaction stored it again. That mark answers with the window's own first prompt, so step
 * over it to the one before. Null when no earlier mark is left.
 */
async function fetchPageBefore(
  storedId: string,
  anchor: number | undefined,
  rowId: number,
  scope: ProfileScope,
  signal: AbortSignal
): Promise<HistoryPage | null> {
  for (let mark: number | null = rowId; mark !== null; mark = await previousPromptRowId(storedId, scope, mark)) {
    const next = await fetchHistoryWindow(storedId, mark, scope, signal)

    if (next.anchorRowId === undefined || next.anchorRowId !== anchor) {
      return next
    }
  }

  return null
}

const asEdgeWindow = (page: HistoryPage): EdgeWindow & HistoryPage => ({ ...page, ...page.edge! })

/**
 * Read forward from a window's last display row (`endOffset - 1`), so the
 * first row returned proves whether the read continues the window. Only the
 * rows after it are returned as `messages`.
 */
async function fetchNewerHistoryPage(
  storedId: string,
  endOffset: number,
  scope: ProfileScope,
  signal: AbortSignal
): Promise<{
  messages: ChatMessage[]
  headRowId?: number
  rawReturned: number
  boundaryRowId?: number
  hasMore: boolean
}> {
  signal.throwIfAborted()

  const route = historyRoute(storedId, scope)

  const query = new URLSearchParams({
    order: 'oldest',
    offset: String(endOffset - 1),
    limit: String(HISTORY_WINDOW_LIMIT),
    include_compacted: 'true',
    tool_preview_chars: String(TOOL_OUTPUT_PREVIEW_CHARS)
  })

  if (route.profile) {
    query.set('profile', route.profile)
  }

  const response = await hermesApi<SessionMessagesResponse>({
    ...route,
    method: 'GET',
    path: `/api/sessions/${encodeURIComponent(storedId)}/messages?${query}`
  })

  signal.throwIfAborted()

  if (!Array.isArray(response.messages) || response.messages.length > HISTORY_WINDOW_LIMIT) {
    throw new Error('History response exceeds the bounded page size.')
  }

  const pageLimit = Number(response.pagination?.limit) || HISTORY_WINDOW_LIMIT
  const newer = response.messages.slice(1)

  return {
    messages: toChatMessages(newer),
    headRowId: rawRowId(response.messages[0]),
    rawReturned: newer.length,
    boundaryRowId: rawRowId(newer.at(-1)),
    hasMore: response.messages.length >= pageLimit
  }
}

function mergeOlderHistoryPages(current: HistoryPage, next: HistoryPage): { contiguous: boolean; page: HistoryPage } {
  // The around route reads forward from a prompt, so a turn longer than the
  // page limit leaves rows between that page's end and this anchor. Never
  // paint that as one continuous transcript: show the older page on its own
  // instead, the way a rail jump to that mark would. Compare display-row
  // offsets (next.endOffset), not coalesced ChatMessage counts: a 120-row
  // tool-heavy page often folds into 1-4 ChatMessages.
  const contiguous = next.endOffset >= current.offset

  if (!contiguous) {
    return { contiguous: false, page: next }
  }

  return {
    contiguous: true,
    page: {
      ...next,
      messages: mergeOlderTranscriptPage(current.messages, next.messages),
      newerAvailable: current.newerAvailable,
      endOffset: Math.max(current.endOffset, next.endOffset),
      boundaryRowId: next.endOffset > current.endOffset ? next.boundaryRowId : current.boundaryRowId
    }
  }
}

function mergeJumpedNewerHistoryPage(
  current: HistoryPage,
  jumped: HistoryPage
): { changed: boolean; page: HistoryPage } {
  if (jumped.offset > current.endOffset) {
    return { changed: true, page: jumped }
  }

  const merged = mergeNewerTranscriptPage(current.messages, jumped.messages)

  if (merged === current.messages) {
    return { changed: false, page: { ...current, newerAvailable: jumped.newerAvailable } }
  }

  return {
    changed: true,
    page: {
      ...current,
      messages: merged,
      newerAvailable: jumped.newerAvailable,
      endOffset: Math.max(current.endOffset, jumped.endOffset),
      boundaryRowId: jumped.endOffset >= current.endOffset ? jumped.boundaryRowId : current.boundaryRowId
    }
  }
}

/**
 * Replace the held window from `promptRowId` on with a page read from that same
 * prompt. The fresh read hydrates the whole turn at once, so a turn the page
 * limit cut keeps its folds and tool results instead of gaining a second copy.
 */
function spliceFromPrompt(current: HistoryPage, reread: HistoryPage, promptRowId: number): HistoryPage {
  const at = current.messages.findIndex(message => message.role === 'user' && message.rowId === promptRowId)

  return {
    ...current,
    messages: [...current.messages.slice(0, at), ...reread.messages],
    newerAvailable: reread.newerAvailable,
    endOffset: reread.endOffset,
    boundaryRowId: reread.boundaryRowId
  }
}

/**
 * The forward offset read does not continue this window (a rotated lineage
 * counts its ancestors' rows; `/around` counts the resolved session's). Continue on
 * `/around`'s own rows instead: first from the window's last prompt mark, whose
 * turn the 120-row page usually cut, then from the next mark once that turn
 * alone fills a page. A lookup the index could not finish is not EOF.
 */
async function resolveShiftedNewerPage(
  storedId: string,
  scope: ProfileScope,
  current: HistoryPage,
  signal: AbortSignal
): Promise<{ changed: boolean; page: HistoryPage }> {
  const userRows = current.messages.flatMap(message =>
    message.role === 'user' && message.rowId !== undefined ? [message.rowId] : []
  )

  const marks = await windowMarks(storedId, scope, userRows)

  if (marks.last !== null) {
    const reread = await fetchHistoryWindow(storedId, marks.last, scope, signal)

    if (reread.endOffset > current.endOffset) {
      return { changed: true, page: spliceFromPrompt(current, reread, marks.last) }
    }
  }

  if (marks.next === null) {
    return { changed: false, page: marks.complete ? { ...current, newerAvailable: false } : current }
  }

  const jumped = await fetchHistoryWindow(storedId, marks.next, scope, signal)

  return mergeJumpedNewerHistoryPage(current, jumped)
}

interface HistoryWindowOptions {
  /** Include runtime, durable id, owner connection/profile, and suppression. */
  scopeKey: string
  storedId: string | null
  scope: ProfileScope
  isCurrent: () => boolean
}

/** A single replaceable display page, never merged into the live message store. */
export function useHistoryWindow({ scopeKey, storedId, scope, isCurrent }: HistoryWindowOptions) {
  const lifetime = useMemo(() => ({ scopeKey }), [scopeKey])
  const latest = useRef({ lifetime, page: null as HistoryPage | null, storedId, scope, isCurrent })
  const pending = useRef<AbortController | null>(null)
  const [reader] = useState(createEdgeReader)
  const [selection, setSelection] = useState<{ lifetime: object; page: HistoryPage } | null>(null)
  const page = selection?.lifetime === lifetime ? selection.page : null

  latest.current = { lifetime, page, storedId, scope, isCurrent }

  const cancel = useCallback(() => {
    pending.current?.abort()
    pending.current = null
  }, [])

  // Publish with the state update: a read that settles before React commits must see the page it belongs to.
  const show = useCallback((owner: object, next: HistoryPage) => {
    latest.current = { ...latest.current, page: next }
    setSelection({ lifetime: owner, page: next })
  }, [])

  /** Have the next page on a side ready before the reader gets there. */
  const readAhead = useCallback(
    (sides: readonly HistorySide[]) => {
      const { page, scope, storedId } = latest.current

      for (const side of sides) {
        if (page?.edge && storedId && (side === 'older' ? page.olderAvailable : page.newerAvailable)) {
          reader.step(storedId, scope, side, page.edge.edges[side]).catch(() => {})
        }
      }
    },
    [reader]
  )

  useEffect(
    () => () => {
      cancel()
      reader.clear()
    },
    [cancel, lifetime, reader]
  )

  const returnToLatest = useCallback(() => {
    cancel()
    reader.clear()
    latest.current = { ...latest.current, page: null }
    setSelection(null)
  }, [cancel, reader])

  /**
   * Grow the window by the rows beside its edge. The edge row itself proves the rows continue the window, so the two
   * sides grow independently, and a window replaced meanwhile simply has another edge. `far`: the turn above is too
   * long to read whole.
   */
  const growEdge = useCallback(
    async (side: HistorySide, beforeCommit?: () => void): Promise<'far' | boolean> => {
      const { lifetime: owner, page: current, scope, storedId } = latest.current
      const from = current?.edge?.edges[side]

      const target = () => {
        const { isCurrent, lifetime, page } = latest.current

        return lifetime === owner && isCurrent() && page?.edge?.edges[side] === from ? page : null
      }

      if (from === undefined || !storedId || !target()) {
        return false
      }

      try {
        const next = await reader.step(storedId, scope, side, from)
        const page = target()

        if (!page || !next) {
          return page ? 'far' : false
        }

        const { edges, rows, ...grown } = joinEdgeRows(asEdgeWindow(page), side, next)

        if (next.rows.length) {
          beforeCommit?.()
        }

        show(owner, { ...grown, edge: { edges, rows } })
        readAhead([side])

        return next.rows.length > 0
      } catch (error) {
        // The row was taken back while on screen: nothing continues from it, the live chat does. Any other failure
        // leaves the window as it is, and the next request tries again.
        if (rowGone(error) && target()) {
          returnToLatest()
        }

        return false
      }
    },
    [readAhead, reader, returnToLatest, show]
  )

  const revealRow = useCallback(
    async (rowId: number, signal: AbortSignal): Promise<string | null> => {
      cancel()

      if (signal.aborted || !Number.isSafeInteger(rowId) || rowId <= 0) {
        return null
      }

      const captured = latest.current

      if (!captured.storedId || !captured.isCurrent()) {
        return null
      }

      const controller = new AbortController()
      pending.current = controller
      const abort = () => controller.abort()
      signal.addEventListener('abort', abort, { once: true })
      let release!: () => void

      const aborted = new Promise<null>(resolve => {
        release = () => resolve(null)
        controller.signal.addEventListener('abort', release, { once: true })
      })

      try {
        const next = await Promise.race([
          fetchHistoryWindow(captured.storedId, rowId, captured.scope, controller.signal),
          aborted
        ])

        if (
          !next ||
          controller.signal.aborted ||
          latest.current.lifetime !== captured.lifetime ||
          !captured.isCurrent()
        ) {
          return null
        }

        // Compaction may have stored the prompt again since the rail listed it; the backend names its row now.
        const target = next.messages.find(message => message.rowId === rowId || message.rowId === next.anchorRowId)

        if (!target) {
          return null
        }

        show(captured.lifetime, next)
        readAhead(['newer', 'older'])

        return target.id
      } catch {
        // Missing/older backend, unreadable row, and failed reads preserve the
        // current page. The caller reports failure and can retry explicitly.
        return null
      } finally {
        signal.removeEventListener('abort', abort)
        controller.signal.removeEventListener('abort', release)

        if (pending.current === controller) {
          pending.current = null
        }
      }
    },
    [cancel, readAhead, show]
  )

  /**
   * Prepend the page before this window's first prompt. The anchor's
   * predecessor comes from the same prompt index the rail draws, so the
   * transcript's entry point and the rail page one range. `beforePrepend` is
   * spent in the same commit as the prepend, exactly like a live-page grow.
   */
  const revealPromptBefore = useCallback(
    async (beforePrepend?: () => void): Promise<boolean> => {
      const captured = latest.current
      const current = captured.page

      // No older rows before this page's first row, or nothing to anchor on yet.
      if (!current?.olderAvailable || !captured.storedId || !captured.isCurrent()) {
        return false
      }

      const anchor = current.messages.find(message => message.role === 'user' && message.rowId !== undefined)?.rowId

      cancel()
      const controller = new AbortController()
      pending.current = controller

      try {
        const rowId = await previousPromptRowId(captured.storedId, captured.scope, anchor)

        if (rowId === null || controller.signal.aborted) {
          // A complete index that lists no prompt before this window means the
          // backend's older rows can never be paged to: retire the offer so the
          // button and the top-edge auto-page stop promising a page that never
          // arrives. An incomplete index still leaves the page untouched for a retry.
          if (
            rowId === null &&
            anchor !== undefined &&
            !controller.signal.aborted &&
            latest.current.page === current &&
            cachedTimelineIndex(timelineIndexKey(captured.storedId, captured.scope))?.complete
          ) {
            setSelection({ lifetime: captured.lifetime, page: { ...current, olderAvailable: false } })
          }

          return false
        }

        const next = await fetchPageBefore(captured.storedId, anchor, rowId, captured.scope, controller.signal)

        if (!next) {
          return false
        }

        // Without offsets nothing says the two pages touch, and they do not: the turn between them was too long.
        const merged = current.edge ? { contiguous: false, page: next } : mergeOlderHistoryPages(current, next)

        // A window replaced while this one was in flight owns the display page.
        if (
          controller.signal.aborted ||
          merged.page.messages === current.messages ||
          latest.current.lifetime !== captured.lifetime ||
          latest.current.page !== current
        ) {
          return false
        }

        if (merged.contiguous) {
          beforePrepend?.()
        }

        show(captured.lifetime, merged.page)
        readAhead(['newer', 'older'])

        return true
      } catch {
        // Missing/older backend, unreadable page, and an index that cannot name
        // the predecessor all leave the page untouched; the caller reports
        // failure and can retry explicitly.
        return false
      } finally {
        if (pending.current === controller) {
          pending.current = null
        }
      }
    },
    [cancel, readAhead, show]
  )

  /** Grow upward from the window's own rows; only where that cannot be done, by the prompt before it. */
  const revealOlder = useCallback(
    async (beforePrepend?: () => void): Promise<boolean> => {
      const { page } = latest.current
      const grew = page?.edge && page.olderAvailable ? await growEdge('older', beforePrepend) : 'far'

      return grew === 'far' ? revealPromptBefore(beforePrepend) : grew
    },
    [growEdge, revealPromptBefore]
  )

  /**
   * Append the next newer display page after this window's end offset so
   * scrolling back down from a historical jump continues smoothly through
   * remaining rows (including turns longer than 120 rows) instead of hitting a
   * hard stop.
   */
  const revealNewer = useCallback(async (): Promise<boolean> => {
    const captured = latest.current
    const current = captured.page

    if (!current?.newerAvailable || !captured.storedId || !captured.isCurrent()) {
      return false
    }

    if (current.edge) {
      return (await growEdge('newer')) === true
    }

    cancel()
    const controller = new AbortController()
    pending.current = controller

    const isStale = () =>
      controller.signal.aborted ||
      latest.current.lifetime !== captured.lifetime ||
      latest.current.page !== current ||
      !captured.isCurrent()

    try {
      const next = await fetchNewerHistoryPage(captured.storedId, current.endOffset, captured.scope, controller.signal)

      if (isStale()) {
        return false
      }

      // A rotated compression lineage counts its ancestors' rows in
      // `/messages?order=oldest`, so the same offset can land anywhere relative
      // to `/around`'s window, overlapping it by part of a page. Row ids are not
      // in display order after compaction, so only the row the read starts on
      // proves it continues this window; otherwise continue on /around's own
      // rows (resolveShiftedNewerPage).
      if (current.boundaryRowId !== undefined && next.headRowId !== current.boundaryRowId) {
        const resolved = await resolveShiftedNewerPage(captured.storedId, captured.scope, current, controller.signal)

        if (isStale()) {
          return false
        }

        setSelection({ lifetime: captured.lifetime, page: resolved.page })

        return resolved.changed
      }

      if (next.rawReturned === 0) {
        setSelection({ lifetime: captured.lifetime, page: { ...current, newerAvailable: false } })

        return false
      }

      const merged = mergeNewerTranscriptPage(current.messages, next.messages)

      setSelection({
        lifetime: captured.lifetime,
        page: {
          ...current,
          messages: merged,
          newerAvailable: next.hasMore,
          endOffset: current.endOffset + next.rawReturned,
          boundaryRowId: next.boundaryRowId ?? current.boundaryRowId
        }
      })

      return merged !== current.messages
    } catch {
      return false
    } finally {
      if (pending.current === controller) {
        pending.current = null
      }
    }
  }, [cancel, growEdge])

  return { page, revealRow, returnToLatest, revealOlder, revealNewer }
}
