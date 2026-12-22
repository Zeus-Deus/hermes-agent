import type { SessionInfo } from '@/hermes'
import { isBrowserHostedDesktop } from '@/lib/platform'
import { activeGateway, gatewayRouteState, isActivePrimary } from '@/store/gateway'
import { $gatewaySwitching } from '@/store/gateway-switch'
import { $showAllProfiles, normalizeProfileKey } from '@/store/profile'
import { setMessages } from '@/store/session'
import type { SessionProfileRoute } from '@/store/session-request-router'
import type { TranscriptTailScope } from '@/store/transcript-tail-cache'
import { isWatchWindow } from '@/store/windows'

import type { ClientSessionState } from '../../../types'

import {
  createPersistedDisplayTranscriptProvenance,
  hasPersistedDisplayTranscriptProvenance
} from './transcript-provenance'
import { cachedSessionRow } from './utils'

/** A warm cache without persisted-display provenance can be just the
 * compressed runtime tail (#73646). Never flash it before history arrives. */
export function paintWarmPreview(
  state: ClientSessionState | undefined,
  listed: SessionInfo | undefined,
  scope: TranscriptTailScope | undefined
): ClientSessionState | undefined {
  if (!state?.storedSessionId || !listed) {
    return undefined
  }

  const expected = createPersistedDisplayTranscriptProvenance({
    lineageRootId: listed._lineage_root_id ?? null,
    scope,
    storedSessionId: state.storedSessionId
  })

  if (!hasPersistedDisplayTranscriptProvenance(state, expected)) {
    return undefined
  }

  setMessages(state.messages)

  return state
}

/** A proven live transcript and its task tray must land together: detaching
 * the tray for a frame shrinks the dock, then lays out the transcript again.
 * Only an explicit, exact cache hit on the already open primary needs neither
 * metadata I/O nor a foreground dial. Pooled sockets need a lease, Webapp
 * refreshes its served set, and single-profile switches must re-home chrome.
 * Activation still resolves the owner again at request time. Keep gateway
 * switching out of resume-owner: queue reconciliation imports it at boot. */
export function readyLiveResumeRow(
  state: ClientSessionState | undefined,
  owner: SessionProfileRoute | undefined,
  authoritativeSnapshot: boolean | undefined
): SessionInfo | undefined {
  if (
    !state?.busy ||
    !state.storedSessionId ||
    !owner?.connectionId ||
    authoritativeSnapshot ||
    !$showAllProfiles.get() ||
    $gatewaySwitching.get() ||
    !isActivePrimary() ||
    isWatchWindow() ||
    isBrowserHostedDesktop()
  ) {
    return undefined
  }

  const row = cachedSessionRow(state.storedSessionId)
  if (
    row?.id !== state.storedSessionId ||
    row.connection_id !== owner.connectionId ||
    !row.profile ||
    normalizeProfileKey(row.profile) !== normalizeProfileKey(owner.profile) ||
    (owner.targetProfile && owner.targetProfile !== owner.profile) ||
    (row._lineage_root_id ?? null) !== state.transcriptProvenance?.lineageRootId
  ) {
    return undefined
  }

  const route = gatewayRouteState(owner.connectionId, owner.profile)
  return route.open && route.gateway === activeGateway() ? row : undefined
}
