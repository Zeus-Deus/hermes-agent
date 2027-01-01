import { useStore } from '@nanostores/react'
import { useLayoutEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router'

import { profileScopeKey } from '@/api/client'
import {
  checkDiscovery,
  type DiscoveryLead,
  dismissDiscovery,
  relatedDiscoveryMemory,
  resolveDiscovery
} from '@/api/discovery'
import { isNewChatRoute } from '@/app/routes'
import { usePaneVisible, useSplitVisible } from '@/components/pane-shell/pane-visibility'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'
import { openExternalLink } from '@/lib/external-link'
import { $freshDraftKey } from '@/store/composer'
import { $configSaved } from '@/store/config-saved'
import { $discoveryEdits } from '@/store/discovery'
import { $focusedAgentOwner, type FocusedAgentOwner } from '@/store/focused-agent'
import { $focusedSessionIsTile } from '@/store/session-focus'

import { suggestionCopy } from './suggestion-copy'

interface DiscoverySuggestionProps {
  offerDraft: (text: string) => void
}

/** A different profile, machine or draft owns a different view, even between request and paint. */
export function DiscoverySuggestion({ offerDraft }: DiscoverySuggestionProps) {
  const { pathname } = useLocation()
  const visible = usePaneVisible()
  const expanded = useSplitVisible()
  const owner = useStore($focusedAgentOwner)
  const tile = useStore($focusedSessionIsTile)
  const draft = useStore($freshDraftKey)
  const revision = useStore($configSaved)
  const scope = profileScopeKey(owner)
  const edit = useStore($discoveryEdits, { keys: [scope] })[scope]

  // Settings overlays and parked panes keep the chat mounted. Only the visible Home owns a visit.
  if (!visible || !expanded || tile || !isNewChatRoute(pathname) || !owner?.connectionId || !owner.profile) {
    return null
  }

  if (edit?.pending || edit?.failures.size) {
    return null
  }

  const key = JSON.stringify([owner.connectionId, owner.profile, draft, revision, edit?.revision])

  return <Suggestion key={key} offerDraft={offerDraft} owner={owner} revision={edit?.revision} />
}

interface SuggestionProps extends DiscoverySuggestionProps {
  owner: FocusedAgentOwner
}

interface Finding {
  lead: DiscoveryLead
  valid: () => boolean
}

function Suggestion({ offerDraft, owner, revision }: SuggestionProps & { revision?: number }) {
  const [finding, setFinding] = useState<Finding | null>(null)
  const visit = useRef(0)
  const { connectionId, profile } = owner

  useLayoutEffect(() => {
    let expiry: ReturnType<typeof setTimeout> | undefined
    const scope = profileScopeKey({ connectionId, profile })
    const unchanged = () => $discoveryEdits.get()[scope]?.revision === revision

    const invalidate = () => {
      ++visit.current
      clearTimeout(first)
      clearTimeout(expiry)
    }

    const refresh = () => {
      invalidate()
      const current = visit.current

      setFinding(null)

      if (document.hidden || !unchanged()) {
        return
      }

      void checkDiscovery({ connectionId, profile })
        .then(item => {
          if (current !== visit.current || !unchanged() || !item || item.expires * 1000 <= Date.now()) {
            return
          }

          setFinding({ lead: item, valid: () => current === visit.current && unchanged() })
          expiry = setTimeout(() => {
            invalidate()
            setFinding(null)
          }, item.expires * 1000 - Date.now())
        })
        // Unavailable/older backends and empty returns leave the regular landing alone.
        .catch(() => undefined)
    }

    const first = setTimeout(refresh, 200)

    document.addEventListener('visibilitychange', refresh)

    return () => {
      invalidate()
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [connectionId, profile, revision])

  return finding ? (
    <SuggestionCard
      {...finding}
      close={() => setFinding(null)}
      key={finding.lead.handle}
      offerDraft={offerDraft}
      owner={owner}
    />
  ) : null
}

interface CardProps extends SuggestionProps, Finding {
  close: () => void
}

function checkedSource(address: string, publisher: string) {
  const url = new URL(address)

  return url.protocol === 'https:' && url.host === publisher && !url.username && !url.password && !url.search && !url.hash
    ? url.href
    : null
}

function SuggestionCard({ close, lead, offerDraft, owner, valid }: CardProps) {
  const { locale, t } = useI18n()
  const copy = suggestionCopy(locale)
  const [memory, setMemory] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)

  const active = () => {
    const focused = $focusedAgentOwner.get()

    return valid() && !document.hidden && !$focusedSessionIsTile.get() && lead.expires * 1000 > Date.now() &&
      focused?.profile === owner.profile && focused.connectionId === owner.connectionId
  }

  const press = async (action: 'dismiss' | 'draft' | 'memory' | 'open') => {
    if (busy || !active()) {
      return
    }

    setBusy(true)
    try {
      if (action === 'dismiss') {
        await dismissDiscovery(owner, lead.handle)
        if (valid()) {
          close()
        }

        return
      }

      if (action === 'memory') {
        const note = memory ? null : await relatedDiscoveryMemory(owner, lead.handle)

        if (active()) {
          setMemory(note)
        }

        return
      }

      const source = checkedSource(await resolveDiscovery(owner, lead.handle), lead.publisher)

      if (!active()) {
        return
      }

      if (!source) {
        close()
      } else if (action === 'draft') {
        // Only a local question and a checked link, never an instruction from the publisher.
        offerDraft(`${copy.question}\n\n${source}`)
      } else {
        openExternalLink(source)
      }
    } catch {
      if (valid()) {
        close()
      }
    } finally {
      if (valid()) {
        setBusy(false)
      }
    }
  }

  return (
    <aside className="discovery-suggestion mx-1 mb-4 min-w-0" data-slot="discovery-suggestion">
      <div className="discovery-welcome-card">
        <div className="flex items-center gap-2">
          <button
            aria-expanded={expanded}
            className="flex min-w-0 flex-1 items-center gap-3 text-start"
            disabled={busy}
            onClick={() => {
              setMemory(null)
              setExpanded(value => !value)
            }}
            type="button"
          >
            <span className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="text-muted-foreground flex items-center gap-2 text-(length:--portal-type-meta-size)">
                <bdi className="truncate">{lead.publisher}</bdi>
                <span aria-hidden>·</span>
                <time className="shrink-0">
                  {new Date(lead.published * 1000).toLocaleDateString(locale, { day: 'numeric', month: 'short' })}
                </time>
              </span>
              <span
                className={`text-(length:--portal-type-tray-card-title-size) font-medium ${expanded ? 'wrap-anywhere' : 'truncate'}`}
                dir="auto"
              >
                {lead.title}
              </span>
            </span>
            <Codicon aria-hidden name={expanded ? 'chevron-up' : 'chevron-down'} />
          </button>
          <Button
            aria-label={t.statusStack.dismiss}
            disabled={busy}
            onClick={() => void press('dismiss')}
            size="icon"
            type="button"
            variant="ghost"
          >
            <Codicon aria-hidden name="close" />
          </Button>
        </div>
        {expanded && (
          <div className="mt-3 flex max-h-[26vh] flex-col items-start gap-3 overflow-y-auto">
            <q className="text-muted-foreground text-(length:--portal-type-body-size) wrap-anywhere" dir="auto">
              {lead.quote}
            </q>
            {memory && (
              <div aria-label={copy.label} className="grid w-full gap-1" role="note">
                <span className="text-muted-foreground text-(length:--portal-type-meta-size)">{copy.label}</span>
                <p className="text-(length:--portal-type-body-size) wrap-anywhere" dir="auto">{memory}</p>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <Button disabled={busy} onClick={() => void press('draft')} size="sm" type="button" variant="secondary">
                {copy.draft}
              </Button>
              <Button disabled={busy} onClick={() => void press('open')} size="sm" type="button" variant="text">
                {t.contextMenu.link.openExternal}
                <Codicon aria-hidden name="link-external" />
              </Button>
              <Button
                aria-expanded={!!memory}
                disabled={busy}
                onClick={() => void press('memory')}
                size="sm"
                type="button"
                variant="text"
              >
                {memory ? copy.hide : copy.memory}
              </Button>
            </div>
          </div>
        )}
      </div>
    </aside>
  )
}
