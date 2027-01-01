import { useId, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'

import { type ProfileScope, profileScopeKey } from '@/api/client'
import { findDiscoveryFeed } from '@/api/discovery'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { Input } from '@/components/ui/input'
import { useI18n } from '@/i18n'

import { FIELD_DESCRIPTIONS, FIELD_LABELS } from './constants'
import { discoveryFeedsCopy } from './discovery-feeds-copy'
import { ListRow, RowFootnoteAction } from './primitives'

interface FeedsProps {
  disabled?: boolean
  onChange: (value: string[]) => void
  profile?: ProfileScope
  value: unknown
}

/** A checked site is a preview, not a permission. Only Add and Remove change the settings draft. */
export function DiscoveryFeedsField({ disabled, onChange, profile, value }: FeedsProps) {
  const { locale, t } = useI18n()
  const [params, setParams] = useSearchParams()
  const label = t.settings.fieldLabels['cron.discoveryFeeds'] ?? FIELD_LABELS['cron.discoveryFeeds']
  const sources: string[] = Array.isArray(value) ? value.filter(v => typeof v === 'string') : []

  const openModel = () => {
    // Keep this settings editor's machine and agent. The row consumes `aux` after focusing.
    const next = new URLSearchParams(params)

    next.delete('field')
    next.set('tab', 'config:model')
    next.set('page', 'auxiliary')
    next.set('aux', 'proactivity')
    setParams(next)
  }

  return (
    <ListRow
      below={
        <div className="mt-3 grid gap-2">
          {sources.map((url, index) => (
            <div className="flex items-center gap-2" key={url}>
              <bdi className="min-w-0 flex-1 wrap-anywhere" dir="ltr">{url}</bdi>
              <Button
                aria-label={`${t.common.remove} ${url}`}
                onClick={() => onChange(sources.filter((_, n) => n !== index))}
                size="icon"
                type="button"
                variant="ghost"
              >
                <Codicon aria-hidden name="close" />
              </Button>
            </div>
          ))}
          {!disabled && sources.length < 3 && (
            <CheckSite
              key={JSON.stringify([profileScopeKey(profile), sources])}
              label={label}
              onAdd={url => onChange([...sources, url])}
              profile={profile}
              sources={sources}
            />
          )}
        </div>
      }
      data-tour="field-cron.discovery_feeds"
      description={
        <>
          {t.settings.fieldDescriptions['cron.discoveryFeeds'] ?? FIELD_DESCRIPTIONS['cron.discoveryFeeds']}
          <RowFootnoteAction onClick={openModel}>{discoveryFeedsCopy(locale).model}</RowFootnoteAction>
        </>
      }
      title={label}
      wide
    />
  )
}

interface CheckSiteProps {
  label: string
  onAdd: (url: string) => void
  profile?: ProfileScope
  sources: string[]
}

function CheckSite({ label, onAdd, profile, sources }: CheckSiteProps) {
  const { locale } = useI18n()
  const c = discoveryFeedsCopy(locale)
  const [site, setSite] = useState('')
  const [checking, setChecking] = useState(false)
  const [feed, setFeed] = useState<string | null>()
  const generation = useRef(0)
  const hint = useId()
  const duplicate = !!feed && sources.includes(feed)

  const check = async () => {
    if (!site.trim() || checking) {
      return
    }

    const ticket = ++generation.current

    setChecking(true)
    const result = await findDiscoveryFeed(site.trim(), profile).catch(() => null)

    if (ticket === generation.current) {
      setFeed(result)
      setChecking(false)
    }
  }

  return (
    <>
      <div className="flex items-center gap-2">
        <Input
          aria-describedby={hint}
          aria-label={label}
          autoComplete="off"
          className="min-w-0 flex-1"
          dir="ltr"
          inputMode="url"
          maxLength={1024}
          onChange={event => {
            ++generation.current
            setSite(event.target.value)
            setChecking(false)
            setFeed(undefined)
          }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void check()
            }
          }}
          placeholder="https://…"
          spellCheck={false}
          value={site}
        />
        <Button disabled={!site.trim() || !!feed} loading={checking} onClick={() => void check()} type="button" variant="secondary">
          {c.check}
        </Button>
      </div>
      <div aria-live="polite" className="text-muted-foreground flex items-center gap-2 empty:hidden" id={hint}>
        {feed === null && c.unavailable}
        {duplicate && c.duplicate}
        {feed && !duplicate && (
          <>
            <bdi className="min-w-0 flex-1 wrap-anywhere" dir="ltr">{feed}</bdi>
            <Button onClick={() => onAdd(feed)} type="button">{c.add}</Button>
          </>
        )}
      </div>
    </>
  )
}
