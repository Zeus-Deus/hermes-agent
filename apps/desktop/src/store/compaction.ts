import { atom, computed } from 'nanostores'

// Per-session flag while auto-compaction runs mid-turn. Without it the
// transcript looks like it reset; per-session so a background chat can't
// clobber the foreground view.
const keyFor = (sessionId: string | null | undefined): string => sessionId ?? ''
const hasSession = (sessions: Record<string, true>, key: string): boolean => Object.hasOwn(sessions, key)

export const $compactingSessions = atom<Record<string, true>>({})

// When each session's current compaction began (epoch ms). Kept beside the
// flag rather than in it so the flag's shape — read by the composer and the
// compact command — stays a plain membership set. The status row times the
// compaction from here: a summary that starts ten hours into a long turn has
// been running for seconds, not ten hours.
const $compactionStartedAt = atom<Record<string, number>>({})

/** Is `sessionId` compacting? Per-session because a transcript may be a tile,
 *  and a tile must never wear the primary chat's compaction state. */
export function sessionCompacting(sessionId: null | string) {
  return computed($compactingSessions, sessions => hasSession(sessions, keyFor(sessionId)))
}

/** Epoch ms the session's in-flight compaction began, or undefined when it is
 *  not compacting. Same per-session scoping as `sessionCompacting`. */
export function sessionCompactionStartedAt(sessionId: null | string) {
  return computed([$compactingSessions, $compactionStartedAt], (sessions, startedAt) => {
    const key = keyFor(sessionId)

    return hasSession(sessions, key) && Object.hasOwn(startedAt, key) ? startedAt[key] : undefined
  })
}

export function setSessionCompacting(sessionId: string | null | undefined, active: boolean): void {
  const key = keyFor(sessionId)
  const sessions = $compactingSessions.get()

  if (active) {
    // A repeated `compacting` frame for the phase already in flight keeps
    // the original start; the timer must not jump back to zero.
    if (hasSession(sessions, key)) {
      return
    }

    $compactionStartedAt.set({ ...$compactionStartedAt.get(), [key]: Date.now() })
    $compactingSessions.set({ ...sessions, [key]: true })

    return
  }

  if (!hasSession(sessions, key)) {
    return
  }

  const next = { ...sessions }
  delete next[key]
  $compactingSessions.set(next)

  const startedAt = { ...$compactionStartedAt.get() }
  delete startedAt[key]
  $compactionStartedAt.set(startedAt)
}

// A manual /compress whose RPC answers `pending` (#97948) returns before the
// compute host is done, so the handler never reaches the branch that renders
// the summary. Claim the session here and let the `compacted`/`ready` edge
// announce the completion instead — that edge is the only one the client gets.
const deferredCompressSessions = new Set<string>()

export function markCompressDeferred(sessionId: string | null | undefined): void {
  deferredCompressSessions.add(keyFor(sessionId))
}

/** Consume the claim. True only for the first terminal edge, so a later
 *  auto-compaction on the same session cannot replay the notice. */
export function takeCompressDeferred(sessionId: string | null | undefined): boolean {
  return deferredCompressSessions.delete(keyFor(sessionId))
}

/** Clear compaction only when the gateway proves the turn resumed or ended. */
export function reconcileSessionCompacting(
  sessionId: string | null | undefined,
  _evidence: 'resumed' | 'terminal'
): void {
  setSessionCompacting(sessionId, false)
}
