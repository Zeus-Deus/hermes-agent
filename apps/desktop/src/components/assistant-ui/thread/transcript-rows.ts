import type { MessageGroup } from './list'

/** One rendered row of the transcript: the groups it draws, as a single turn. */
export interface TranscriptRow {
  group: MessageGroup
  /** Index in the visible groups of the last one it draws. */
  last: number
  /** Whether its finished work may fold: a turn, or replies a later prompt has closed. */
  foldWork: boolean
}

/**
 * The rows for the visible groups. A page can start inside a turn, and the replies above its first
 * prompt then have no turn of their own (`standalone`). They are drawn as one row, the way they are
 * drawn once their prompt loads, so that page adds to the row instead of replacing it: rebuilding
 * every loaded reply of a long tool turn froze the scroll for about 200ms. The budget still counts
 * them one by one. `splitAt` (the branch divider) always falls between two rows.
 */
export function transcriptRows(groups: readonly MessageGroup[], splitAt: number | null): TranscriptRow[] {
  const rows: TranscriptRow[] = []
  let lead: Extract<MessageGroup, { kind: 'turn' }> | null = null

  groups.forEach((group, index) => {
    if (group.kind === 'turn') {
      rows.push({ foldWork: true, group, last: index })

      return
    }

    if (lead && index !== splitAt) {
      lead.ids.push(group.id)
      lead.indices.push(group.index)
      lead.weight += group.weight
      rows.at(-1)!.last = index

      return
    }

    lead = { id: group.id, ids: [group.id], indices: [group.index], kind: 'turn', weight: group.weight }
    rows.push({ foldWork: false, group: lead, last: index })
  })

  for (const row of rows) {
    row.foldWork ||= groups[row.last + 1]?.kind === 'turn'
  }

  return rows
}

/** The row keys of every message a group draws. */
export const memberKeys = (group: MessageGroup, rowKeys: readonly string[]): string[] =>
  (group.kind === 'turn' ? group.indices : [group.index]).map(index => rowKeys[index] ?? group.id)

/** The row a visible-group index falls on (the branch divider's place): the rows that end before it. */
export const rowAt = (rows: readonly TranscriptRow[], groupIndex: number | null): number | null =>
  groupIndex === null ? null : rows.filter(({ last }) => last < groupIndex).length

/**
 * React keys for runs of messages that grow at either end. A run keeps its key while it shares a
 * member with a run of the previous list; keyed by its first member, every page loading in front
 * of it was a new run.
 */
export class RunKeys {
  private byMember = new Map<string, string>()

  /** One key per run, never the same one twice. Idempotent per input. */
  resolve(runs: readonly (readonly string[])[]): string[] {
    const byMember = new Map<string, string>()
    const used = new Set<string>()

    const keys = runs.map(members => {
      const carried = members.map(member => this.byMember.get(member)).find(key => key !== undefined && !used.has(key))
      const base = carried ?? members[0] ?? ''
      let key = base

      for (let n = 1; used.has(key); n += 1) {
        key = `${base}#${n}`
      }

      used.add(key)
      members.forEach(member => byMember.set(member, key))

      return key
    })

    this.byMember = byMember

    return keys
  }
}
