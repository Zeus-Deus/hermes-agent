import { computed } from 'nanostores'

import { stableRecord } from '@/lib/stable-array'

import { $backgroundStatusBySession, type ComposerStatusItem, isAwaitedBackgroundWork } from './composer-status'
import { $sessions, lineageAliases } from './session'
import { $sessionDotStateById } from './session-dot-state'
import { $sessionStates } from './session-states'

export type SidebarActivity = ComposerStatusItem

let previous: Readonly<Record<string, SidebarActivity>> = {}

/** The awaited background process a sidebar row is monitoring, keyed by stored
 *  session id (every lineage alias). Present only while the row's resolved
 *  status is `background`: an active turn, a delegated agent or a blocking
 *  prompt keeps its own treatment and shows no monitoring cue.
 *
 *  Read from the session's own `process.list` snapshot, so it covers sessions
 *  this window has opened. A row lit only by the app-wide roster carries a bare
 *  count that cannot tell a watcher from a silent server, and stays unmarked. */
export const $sidebarActivityById = computed(
  [$sessionStates, $backgroundStatusBySession, $sessions, $sessionDotStateById],
  (states, items, sessions, statuses) => {
    const next: Record<string, SidebarActivity> = {}

    for (const [runtimeId, processes] of Object.entries(items)) {
      const activity = processes.find(isAwaitedBackgroundWork)

      if (!activity) {
        continue
      }

      // Same runtime→stored bridge as $backgroundRunningSessionIds.
      for (const alias of lineageAliases(states[runtimeId]?.storedSessionId ?? runtimeId, sessions)) {
        if (statuses[alias] === 'background' && !next[alias]) {
          next[alias] = activity
        }
      }
    }

    return (previous = stableRecord(previous, next))
  }
)
