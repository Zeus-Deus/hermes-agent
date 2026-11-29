import type { ModelSpeedOptionsResult } from '@hermes/shared'
import { useQuery } from '@tanstack/react-query'

import type { HermesGateway } from '@/hermes'
import { modelOptionsQueryKey } from '@/lib/model-options'

export interface ModelSpeedOwner {
  gateway?: HermesGateway
  ownerConnectionId?: string
  profile?: string
  request?: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
  sessionId?: string | null
}

const ownerIds = new WeakMap<object, number>()
let nextOwnerId = 0

function fallbackOwnerId(dispatch: object | undefined): string | undefined {
  if (!dispatch) {return undefined}
  let id = ownerIds.get(dispatch)

  if (id === undefined) {
    id = ++nextOwnerId
    ownerIds.set(dispatch, id)
  }

  return `speed-owner-${id}`
}

export function useModelSpeedOptions(owner: ModelSpeedOwner, provider: string, model: string) {
  const { gateway, ownerConnectionId, profile, request, sessionId } = owner
  const scopedOwnerId = ownerConnectionId || fallbackOwnerId(gateway ?? request)

  const query = useQuery({
    queryKey: [
      'model-speed-options',
      ...modelOptionsQueryKey(profile, sessionId, scopedOwnerId).slice(1),
      provider,
      model
    ],
    queryFn: async (): Promise<ModelSpeedOptionsResult> => {
      // A primary request callback follows focus; its gateway is pinned to this owner.
      const dispatch = gateway?.request.bind(gateway) ?? request

      if (!dispatch) {return {}}

      return dispatch<ModelSpeedOptionsResult>('model.speed_options', {
        model,
        provider,
        ...(sessionId ? { session_id: sessionId } : {}),
        ...(profile && (gateway || !sessionId) ? { profile } : {})
      })
    },
    enabled: Boolean(request || gateway),
    retry: false,
    staleTime: 15_000
  })

  return query.isError ? undefined : query.data
}
