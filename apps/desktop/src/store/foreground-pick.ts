// One foreground route pick per window. A rail square and a source switch are
// both "show me this (connection, profile)" gestures, and the newest one wins:
// claiming a pick aborts the one still dialing and runs its hook, so a slow
// dial for an earlier click can neither hold the switch mutex nor publish its
// route over the newer pick when it finally settles.
//
// Neutral module so store/profile (rail picks) and store/connections (source
// switches) can share it without importing each other.

interface ForegroundPick {
  controller: AbortController
  onSuperseded?: () => void
}

let current: ForegroundPick | null = null
const observers = new Set<() => void>()

/** Start a foreground pick; the previous one (if still unsettled) is superseded. */
export function claimForegroundPick(onSuperseded?: () => void): AbortSignal {
  const previous = current
  const controller = new AbortController()

  current = { controller, onSuperseded }

  if (previous) {
    previous.controller.abort()
    previous.onSuperseded?.()
  }

  for (const observer of [...observers]) {
    observer()
  }

  return controller.signal
}

/**
 * Watch for foreground picks without claiming one: the silent boot restore is
 * not a gesture, so it never supersedes a pick, but a pick made while it is
 * still dialing must win over it. Returns the unsubscribe.
 */
export function observeForegroundPicks(listener: () => void): () => void {
  observers.add(listener)

  return () => {
    observers.delete(listener)
  }
}

/** A pick that settled (landed or failed) stops being supersedable. */
export function settleForegroundPick(signal: AbortSignal): void {
  if (current?.controller.signal === signal) {
    current = null
  }
}

export function _resetForegroundPickForTests(): void {
  current = null
  observers.clear()
}
