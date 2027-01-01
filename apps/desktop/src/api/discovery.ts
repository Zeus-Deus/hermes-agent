import type { FocusedAgentOwner } from '@/store/focused-agent'

import { capabilityScoped, hermesApiAs, type ProfileScope } from './client'

export interface DiscoveryLead {
  expires: number
  handle: string
  published: number
  publisher: string
  quote: string
  title: string
}

const path = (owner: FocusedAgentOwner, action: string) =>
  `/api/cron/discovery/${action}?profile=${encodeURIComponent(owner.profile)}`

/** Probe only after a deliberate press. Never include a private link in a request path. */
export async function findDiscoveryFeed(site: string, scope?: ProfileScope): Promise<string | null> {
  const target = capabilityScoped(scope)
  const url = new URL(site.includes('://') ? site : `https://${site}`)

  if (!target.profile || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    return null
  }

  const result = await window.hermesDesktop.api<{ feed: string | null }>({
    ...target,
    body: { url: url.href },
    method: 'POST',
    path: `/api/cron/discovery/feed?profile=${encodeURIComponent(target.profile)}`,
    timeoutMs: 25_000
  })

  return result.feed && new URL(result.feed).origin === url.origin ? result.feed : null
}

/** A return to Home can use an already-connected machine, never start a second one. */
export async function checkDiscovery(owner: FocusedAgentOwner): Promise<DiscoveryLead | null> {
  const result = await hermesApiAs<{ lead: DiscoveryLead | null }>(owner, {
    method: 'POST',
    passive: true,
    path: path(owner, 'check'),
    priority: undefined,
    timeoutMs: 90_000
  })

  return result.lead
}

export async function relatedDiscoveryMemory(owner: FocusedAgentOwner, handle: string): Promise<string> {
  const result = await hermesApiAs<{ memory: string }>(owner, {
    path: path(owner, `${encodeURIComponent(handle)}/memory`)
  })

  return result.memory
}

export async function resolveDiscovery(owner: FocusedAgentOwner, handle: string): Promise<string> {
  const result = await hermesApiAs<{ url: string }>(owner, {
    path: path(owner, `${encodeURIComponent(handle)}/source`)
  })

  return result.url
}

export function dismissDiscovery(owner: FocusedAgentOwner, handle: string) {
  return hermesApiAs(owner, { method: 'POST', path: path(owner, `${encodeURIComponent(handle)}/dismiss`) })
}
