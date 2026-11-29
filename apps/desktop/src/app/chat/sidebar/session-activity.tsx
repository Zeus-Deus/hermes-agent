import { useStore } from '@nanostores/react'

import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { summarizeShellCommand } from '@/lib/summarize-command'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $sidebarRowMeta } from '@/store/layout'
import { $sidebarActivityById, type SidebarActivity } from '@/store/sidebar-activity'

/** The task label explains the monitoring state; it never determines it. */
function activityLabel(activity: SidebarActivity): string {
  return activity.title.startsWith('# ') ? activity.title.slice(2).trim() : summarizeShellCommand(activity.title)
}

/** Opt-in (Filters → Show → Monitoring) cue for a row whose agent has yielded
 *  and is only waiting on a background process to report back. */
export function SidebarSessionActivity({ sessionId }: { sessionId: string }) {
  const enabled = useStore($sidebarRowMeta).includes('activity')

  // Opting out also avoids subscribing to this row's background activity.
  return enabled ? <SessionActivityIcon sessionId={sessionId} /> : null
}

function SessionActivityIcon({ sessionId }: { sessionId: string }) {
  const { t } = useI18n()
  // A selector, so the row repaints for its own activity only, never for text
  // deltas in unrelated sessions.
  const activity = useStoreSelector($sidebarActivityById, all => all[sessionId])

  if (!activity) {
    return null
  }

  const label = activityLabel(activity) || t.sidebar.row.activity

  // The row's status already reports that the session is live. This steady
  // glyph says why: it is waiting, not working. Never a second spinner.
  return (
    <Tip label={label}>
      <span
        aria-label={label}
        className="inline-flex size-3.5 shrink-0 items-center justify-center text-(--ui-text-tertiary) focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sidebar-ring"
        data-session-activity=""
        role="img"
        tabIndex={0}
      >
        <Codicon name="pulse" size="0.875rem" />
      </span>
    </Tip>
  )
}
