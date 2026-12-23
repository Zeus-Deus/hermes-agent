import { getLatestSessionMessages, type SessionInfo } from '@/hermes'
import { sessionOwnerRouteFromRow } from '@/store/session-request-router'
import { $sessionStates, $sessionTiles, sessionOwnerOpenable } from '@/store/session-states'

import { transcriptRestScope } from './provisional-transcript'
import { ambientResumeConnectionId } from './resume-owner'

/**
 * Read a chat's newest page before its resume asks for it (HADESK-427): on the press of its row, and
 * again on the click, which joins the press's read. Only for a row whose owner is proven and whose
 * transcript is not already in hand. A speculative untagged read could poison another backend's tail.
 */
export function seedTranscriptRead(sessionId: string, row: SessionInfo | undefined): void {
  const ownerRoute = sessionOwnerRouteFromRow(row)

  if (
    !sessionId ||
    !ownerRoute ||
    Object.values($sessionStates.get()).some(state => state?.storedSessionId === sessionId) ||
    $sessionTiles.get().some(tile => tile.storedSessionId === sessionId) ||
    !sessionOwnerOpenable(sessionId, ownerRoute)
  ) {
    return
  }

  void Promise.resolve()
    .then(() =>
      getLatestSessionMessages(sessionId, transcriptRestScope(ownerRoute, row, ambientResumeConnectionId()), {
        handoff: 'seed'
      })
    )
    .catch(() => undefined)
}
