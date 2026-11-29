import { RECONNECT_ATTEMPT_TIMEOUT_MS, SOURCE_SWITCH_DIAL_TIMEOUT_MS, withTimeout } from '@/lib/with-timeout'
import { $primaryGatewayRoute } from '@/store/gateway-primary-route'

const normKey = (profile: string | null | undefined): string => (profile ?? '').trim() || 'default'

/** True when `connectionId` is the window's already-attached source AND main
 *  says `profile` rides the backend that source's primary socket is already
 *  connected to — a one-host-many-profiles remote (`sharedRemote`, #96493) or
 *  the one local host backend that serves every local profile under
 *  multiplex-only (`sharedPrimary`, #118246). Either way a registry secondary
 *  would be a SECOND WebSocket to the SAME process: on a remote it accept/closes
 *  in ~30ms and never runs `session.create`; on the local host backend it joins
 *  the chat's transport fan-out and the renderer receives every event twice
 *  (garbled streaming text + a duplicate interim bubble, #120005). Isolated
 *  SSH/pooled backends (neither flag) still get their own secondary. */
export async function ridesPrimaryBackend(
  connectionId: null | string,
  profile: string,
  isPrimaryRegistryRoute: (connectionId: string, profile: string) => boolean
): Promise<boolean> {
  const id = String(connectionId ?? '').trim()
  const key = normKey(profile)

  if (!id || id !== $primaryGatewayRoute.get().connectionId) {
    return false
  }

  if (isPrimaryRegistryRoute(id, key)) {
    return false
  }

  const desktop = window.hermesDesktop

  if (!desktop?.getConnectionFor) {
    return false
  }

  // Local owner routes need the pooled registry dial's budget: keep one probe alive rather than
  // timing out and repeating the same dial. Remote probe failures still ride the primary.
  try {
    const conn = await withTimeout(
      desktop.getConnectionFor({ connectionId: id, profile: key }),
      $primaryGatewayRoute.get().mode === 'local' ? SOURCE_SWITCH_DIAL_TIMEOUT_MS : RECONNECT_ATTEMPT_TIMEOUT_MS,
      `Timed out resolving the backend route for "${key}"`
    )

    return conn?.sharedRemote === true || conn?.sharedPrimary === true
  } catch (error) {
    // A failed remote probe rides primary to avoid a ghost socket (#96493).
    // A local probe must fail closed: guessing primary can mint a session on the
    // wrong owner (#101416), while a second dial can duplicate the host socket (#120005).
    if ($primaryGatewayRoute.get().mode === 'local') {
      throw error
    }

    return true
  }
}
