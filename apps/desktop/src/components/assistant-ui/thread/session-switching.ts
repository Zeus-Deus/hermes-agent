import { threadScrollDistanceFromBottom, type ThreadScrollMetrics, type ThreadScrollState } from '@/store/thread-scroll'

/**
 * `data-session-switching` — the supported hook for styling a chat switch.
 *
 * Core sets it on the chat surface root (`[data-chat-surface]`, one per pane:
 * the primary chat and every tile) while that surface is placing a transcript:
 * from the frame a routed session starts loading, or a different transcript
 * lands, until its rows are on screen and the restored scroll position has
 * settled. Theme CSS may target the attribute (hide the transcript while it is
 * set, fade it in when it goes); internal class names and the surface's inner
 * structure are not a contract.
 *
 * Several phases can hold the marker at once (the load, then the scroll
 * restore). Each holder releases only itself, and the attribute goes when the
 * last one does, so a phase ending can never clear another's mark mid-switch.
 *
 * Every holder also arms its own fallback timer. The scroll-restore settle loop
 * normally clears the last holder within a few frames, but a lost release
 * (unmounted observer, throttled rAF, a theme that reads the attribute) must
 * not strand the transcript behind a mask forever. Per-holder timers matter:
 * the load phase can outlive its window while the restore phase is already
 * holding, and one shared timer would reveal that later phase early.
 */
export const SESSION_SWITCHING_ATTRIBUTE = 'data-session-switching'

/** Upper bound one holder can keep the marker set, whatever happens to its owner. */
export const SESSION_SWITCHING_SAFETY_MS = 500

const holders = new WeakMap<Element, Set<symbol>>()

/** A click can leave a zero-length DOM selection in ordinary transcript
 *  text. Blink keeps searching the inert tree for a visible caret on every
 *  layout and hit test. Drop only that obsolete point, never a selection
 *  being copied or a caret in an editor (including inline message edits). */
export function releaseHiddenTranscriptCaret(viewport: HTMLElement): void {
  const selection = viewport.ownerDocument.getSelection()
  const anchor = selection?.anchorNode

  // In Chromium isCollapsed can flush layout of the newly inert pane. Most
  // switches have no caret here at all (it belongs to the composer).
  if (!anchor || !viewport.contains(anchor)) {
    return
  }

  const element = anchor instanceof Element ? anchor : anchor.parentElement

  if (!element?.closest('input, textarea, [contenteditable]') && selection.isCollapsed) {
    selection.removeAllRanges()
  }
}

/** A returning first page can already be exactly where the reader left it.
 *  Avoid blanking and restyling the whole transcript for a no-op bottom pin.
 *  Keep the settle loop for late growth and any independent loading hold.
 *  `position` is the viewport as the restore found it, before its target is
 *  applied: the caller reads once, applies, and only then takes the hold. */
export function scrollRestoreNeedsMask(
  position: ThreadScrollMetrics,
  remembered: ThreadScrollState | undefined,
  settledReveal: boolean
): boolean {
  const returningAtBottom = remembered ? remembered.kind === 'bottom' : settledReveal

  return !(returningAtBottom && position.clientHeight > 0 && threadScrollDistanceFromBottom(position) <= 1)
}

/** Whether a restore has already put a chat at its bottom, in the commit its rows landed in. */
export function landedAtBottom(
  target: ThreadScrollState,
  { clientHeight, scrollHeight }: Pick<ThreadScrollMetrics, 'clientHeight' | 'scrollHeight'>,
  appliedTop: number | null
): boolean {
  return (
    target.kind === 'bottom' && clientHeight > 0 && appliedTop !== null && appliedTop >= scrollHeight - clientHeight - 1
  )
}

/** On a transcript viewport whose restore already landed: the app's own switch mask leaves it visible. */
export const RESTORE_LANDED_ATTRIBUTE = 'data-restore-landed'

/**
 * `holdSessionSwitching` for the scroll restore. A chat already at its bottom has no jump to hide
 * (its resize observer re-pins it before each paint), and hiding it anyway restyled every element of
 * the transcript twice and kept it off screen for two frames. The marker stays set for themes.
 */
export function holdRestoreSwitching(viewport: HTMLElement, landed: boolean): () => void {
  viewport.toggleAttribute(RESTORE_LANDED_ATTRIBUTE, landed)
  const release = holdSessionSwitching(viewport)

  return () => {
    release()
    viewport.removeAttribute(RESTORE_LANDED_ATTRIBUTE)
  }
}

/** Mark the chat surface containing `from` as switching; returns the release. */
export function holdSessionSwitching(from: HTMLElement | null): () => void {
  const surface = from?.closest<HTMLElement>('[data-chat-surface]')

  if (!surface) {
    return () => {}
  }

  const held = holders.get(surface) ?? new Set<symbol>()
  const token = Symbol('session-switch')
  holders.set(surface, held)
  held.add(token)
  surface.setAttribute(SESSION_SWITCHING_ATTRIBUTE, 'true')

  let released = false
  let timer = 0

  const release = () => {
    if (released) {
      return
    }

    released = true
    window.clearTimeout(timer)

    if (!held.delete(token) || held.size > 0) {
      return
    }

    // A later hold may already own the surface; never let an older holder
    // clear the new phase's marker.
    if (holders.get(surface) === held) {
      holders.delete(surface)
      surface.removeAttribute(SESSION_SWITCHING_ATTRIBUTE)
    }
  }

  timer = window.setTimeout(release, SESSION_SWITCHING_SAFETY_MS)

  return release
}
