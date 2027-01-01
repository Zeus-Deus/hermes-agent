import { map } from 'nanostores'

import { capabilityScoped, type ProfileScope, profileScopeKey } from '@/api/client'

type DiscoveryWrite = 'sources' | 'reviewer' | 'main'

interface DiscoveryEdit {
  pending: number
  revision: number
  failures: ReadonlyMap<DiscoveryWrite, number>
}

/** Each editor can outlive its page. Only the last one to settle can let that owner's Home check again. */
export const $discoveryEdits = map<Record<string, DiscoveryEdit>>()

export function holdDiscovery(scope: ProfileScope, write: DiscoveryWrite = 'sources') {
  const { connectionId, profile } = capabilityScoped(scope)
  const key = profileScopeKey({ connectionId: connectionId ?? 'local', profile })
  const previous = $discoveryEdits.get()[key]
  const revision = (previous?.revision ?? 0) + 1

  $discoveryEdits.setKey(key, {
    pending: (previous?.pending ?? 0) + 1,
    revision,
    failures: previous?.failures ?? new Map()
  })

  return (saved: boolean | 'cancelled') => {
    const edit = $discoveryEdits.get()[key]
    const failures = new Map(edit.failures)

    // Only a retry started after this kind of failure can clear it. A declined warning
    // didn't write anything, and a model change can't repair a refused source removal.
    if (saved === false) {
      failures.set(write, edit.revision)
    } else if (saved === true && (failures.get(write) ?? 0) < revision) {
      failures.delete(write)
    }

    $discoveryEdits.setKey(key, { ...edit, pending: edit.pending - 1, failures })
  }
}
