import { capabilityScoped, hermesApi, type ProfileScope, sessionReadOwnerPin } from '@/api/client'
import { TOOL_OUTPUT_PREVIEW_CHARS } from '@/api/sessions'
import { type ChatMessage, toChatMessages } from '@/lib/chat-messages'
import type { SessionMessage, SessionMessagesResponse } from '@/types/hermes'

/** Rows per read beside a window. A tool-heavy turn folds hundreds of rows into one line. */
export const EDGE_PAGE_LIMIT = 500

/** Reads one step may take to get past a turn that fills whole pages. */
const MAX_TURN_READS = 4

/** A page read ahead is used this long; after that the chat may have moved on and it is read again. */
const AHEAD_MS = 30_000

export type HistorySide = 'newer' | 'older'

/** The around route is intentionally isolated from tail/backfill bookkeeping. */
export interface HistoryWindowResponse extends SessionMessagesResponse {
  pagination: NonNullable<SessionMessagesResponse['pagination']> & {
    has_older: boolean
    has_newer: boolean
    row_id?: number
    /** The outermost rows read, shown or not. A backend that sends them can read on from any row. */
    first_row_id?: null | number
    last_row_id?: null | number
  }
}

/** A window as the rows it was read from, and the rows it continues from on either side. */
export interface EdgeWindow {
  edges: Record<HistorySide, number>
  messages: ChatMessage[]
  newerAvailable: boolean
  olderAvailable: boolean
  rows: SessionMessage[]
}

export interface EdgeRows {
  edge: number
  more: boolean
  rows: SessionMessage[]
}

type ReadEdge = (side: HistorySide, rowId: number) => Promise<EdgeRows>

export function historyRoute(storedId: string, scope: ProfileScope) {
  // Owner connection pin (#125372): an around-read for a session owned by
  // another registry connection must read THAT host, not the ambient one.
  return {
    ...capabilityScoped(scope),
    ...(typeof scope === 'object' && scope?.connectionId === 'local' ? { connectionId: 'local' } : {}),
    ...sessionReadOwnerPin(storedId, scope)
  }
}

export function rawRowId(message: SessionMessage | undefined): number | undefined {
  return message?.row_id ?? (typeof message?.id === 'number' ? message.id : undefined)
}

/** The backend's own answer for a row that is no longer shown, not any 404 (a missing route, a proxy). */
export const rowGone = (error: unknown) => String(error).includes('Prompt not found')

async function fetchBeside(storedId: string, scope: ProfileScope, side: HistorySide, rowId: number): Promise<EdgeRows> {
  const route = historyRoute(storedId, scope)

  const query = new URLSearchParams({
    row_id: String(rowId),
    side,
    limit: String(EDGE_PAGE_LIMIT),
    tool_preview_chars: String(TOOL_OUTPUT_PREVIEW_CHARS)
  })

  if (route.profile) {
    query.set('profile', route.profile)
  }

  const { messages, pagination } = await hermesApi<HistoryWindowResponse>({
    ...route,
    method: 'GET',
    path: `/api/sessions/${encodeURIComponent(storedId)}/messages/around?${query}`
  })

  if (!Array.isArray(messages) || messages.length > EDGE_PAGE_LIMIT) {
    throw new Error('History response exceeds the bounded page size.')
  }

  const edge = side === 'older' ? pagination.first_row_id : pagination.last_row_id

  return {
    edge: edge ?? rowId,
    more: edge != null && (side === 'older' ? pagination.has_older : pagination.has_newer),
    rows: messages
  }
}

const isPrompt = (message: ChatMessage) => message.role === 'user' && message.rowId !== undefined

/**
 * The rows above `rowId`, back to a prompt: a window that opens mid-turn would show an answer without its question,
 * and its steps unfolded, thousands of them in a long turn. Null when that prompt is further than the reads allowed.
 */
export async function readOlderTurns(read: ReadEdge, rowId: number): Promise<EdgeRows | null> {
  let found: EdgeRows = { edge: rowId, more: true, rows: [] }

  for (let reads = 0; reads < MAX_TURN_READS && found.more; reads += 1) {
    const next = await read('older', found.edge)
    found = { ...next, rows: [...next.rows, ...found.rows] }

    const prompt = found.more ? toChatMessages(found.rows).find(isPrompt)?.rowId : undefined

    if (prompt !== undefined) {
      return { edge: prompt, more: true, rows: found.rows.slice(found.rows.findIndex(row => rawRowId(row) === prompt)) }
    }
  }

  return found.more ? null : found
}

/** The rows below `rowId`, up to a page that shows more than the turn already on screen: its steps fold into one line. */
export async function readNewerTurns(read: ReadEdge, rowId: number): Promise<EdgeRows> {
  let found: EdgeRows = { edge: rowId, more: true, rows: [] }

  for (let reads = 0; reads < MAX_TURN_READS && found.more; reads += 1) {
    const next = await read('newer', found.edge)
    found = { ...next, rows: [...found.rows, ...next.rows] }

    if (toChatMessages(next.rows).some(isPrompt)) {
      break
    }
  }

  return found
}

/** Steps beside a window, each side one ahead of the reader. */
export function createEdgeReader() {
  const ahead = new Map<HistorySide, { at: number; rowId: number; step: Promise<EdgeRows | null> }>()

  return {
    clear: () => ahead.clear(),
    /** What the window grows by from `rowId`; null when the turn above is too long to read whole. */
    step(storedId: string, scope: ProfileScope, side: HistorySide, rowId: number): Promise<EdgeRows | null> {
      const held = ahead.get(side)

      if (held?.rowId === rowId && Date.now() - held.at < AHEAD_MS) {
        return held.step
      }

      const read: ReadEdge = (at, from) => fetchBeside(storedId, scope, at, from)
      const step = side === 'older' ? readOlderTurns(read, rowId) : readNewerTurns(read, rowId)
      const entry = { at: Date.now(), rowId, step }
      ahead.set(side, entry)
      // Nobody may be waiting for a step read ahead: drop a failed one so the next request tries again.
      step.catch(() => {
        if (ahead.get(side) === entry) {
          ahead.delete(side)
        }
      })

      return step
    }
  }
}

/**
 * `page` with the rows read on one side. A turn cut by the page edge is folded again from its own rows, so it reads as
 * if it had been loaded at once; every other message keeps its identity.
 */
export function joinEdgeRows<T extends EdgeWindow>(page: T, side: HistorySide, next: EdgeRows): T {
  const held = new Set(page.rows.map(rawRowId))
  const fresh = next.rows.filter(row => !held.has(rawRowId(row)))
  const cut = side === 'older' ? page.messages.findIndex(isPrompt) : page.messages.findLastIndex(isPrompt)
  const cutRow = cut < 0 ? -1 : page.rows.findIndex(row => rawRowId(row) === page.messages[cut].rowId)
  const edges = { ...page.edges, [side]: next.edge }

  if (side === 'older') {
    const head = cutRow < 0 ? page.rows : page.rows.slice(0, cutRow)

    return {
      ...page,
      edges,
      messages: [...toChatMessages([...fresh, ...head]), ...(cutRow < 0 ? [] : page.messages.slice(cut))],
      olderAvailable: next.more,
      rows: [...fresh, ...page.rows]
    }
  }

  const tail = cutRow < 0 ? page.rows : page.rows.slice(cutRow)

  return {
    ...page,
    edges,
    messages: [...(cutRow < 0 ? [] : page.messages.slice(0, cut)), ...toChatMessages([...tail, ...fresh])],
    newerAvailable: next.more,
    rows: [...page.rows, ...fresh]
  }
}
