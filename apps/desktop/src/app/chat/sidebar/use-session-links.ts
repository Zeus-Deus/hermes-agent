import { useStore } from '@nanostores/react'
import { computed } from 'nanostores'
import { useMemo } from 'react'

import { useContributions } from '@/contrib'
import type { DesktopAgentRoster } from '@/global'
import type { SessionInfo } from '@/hermes'
import {
  SESSION_LINKS_AREA,
  type SessionLink,
  type SessionLinkEndpoint,
  type SessionLinksContribution
} from '@/lib/session-links'
import { $hiddenSidebarAgents } from '@/store/agent-sidebar-preferences'
import { $fleetRoster } from '@/store/fleet-roster'
import { machineOrderKey } from '@/store/portal-agent-order'
import { sessionMatchesStoredId } from '@/store/session'

import { groupPortalBranches } from './portal/portal-branch-groups'
import { agentKey, machineDisclosure, sessionAgentKey, type useSimplifiedAgents } from './use-simplified-agents'

function useContributedLinks() {
  const contributions = useContributions(SESSION_LINKS_AREA)
  const store = useMemo(() => {
    const sources = contributions.flatMap(item => {
      const links = (item.data as SessionLinksContribution | undefined)?.links

      return links && typeof links.get === 'function' && typeof links.listen === 'function' ? [links] : []
    })

    return computed(sources, (...lists) => lists.flatMap(list => (Array.isArray(list) ? list : [])))
  }, [contributions])

  return useStore(store)
}

interface LinkScope {
  agents: ReturnType<typeof useSimplifiedAgents>
  ambiguousIds: ReadonlySet<string>
  expanded: Record<string, boolean>
  projects: ReadonlyMap<string, ReadonlyMap<string, string | null>>
  searching: boolean
}

/** Use only the already filtered, unpinned loose chats. A real fork cluster stays intact. */
function candidates(scope: LinkScope, hidden: readonly string[]) {
  const rows = new Map<string, SessionInfo[]>()

  for (const agent of scope.agents.agents) {
    const key = agentKey(agent)
    const projects = scope.projects.get(key)

    if (!projects || hidden.includes(key)) {
      continue
    }

    // Two public aliases would render the same parent and all of its children twice.
    if (rows.has(key)) {
      rows.set(key, [])
      continue
    }

    const loose = scope.agents.sessionsByAgent
      .get(key)
      ?.filter(row => !row.provisional && !row.archived && projects.get(row.id) === null)
    const roots = groupPortalBranches(loose ?? []).filter(cluster => !cluster.branches.length)
    rows.set(
      key,
      roots.map(cluster => cluster.parent)
    )
  }

  return rows
}

function only<T>(matches: T[] | undefined) {
  return matches?.length === 1 ? matches[0] : undefined
}

/** No ambient-owner fallback: the actual row, not a plugin payload, will be opened. */
function resolveEndpoint(endpoint: SessionLinkEndpoint, roster: DesktopAgentRoster, rows: Map<string, SessionInfo[]>) {
  if (!endpoint) {
    return
  }

  const { connectionId, profile, targetProfile, installId, sessionId } = endpoint

  if (
    ![connectionId, profile, targetProfile, installId, sessionId].every(
      value => typeof value === 'string' && value.trim()
    )
  ) {
    return
  }

  const source = only(roster.sources.filter(item => item.connectionId === connectionId))
  const agent = only(roster.agents.filter(item => item.connectionId === connectionId && item.profile === profile))

  if (
    !source?.reachable ||
    source.needsSignIn ||
    source.installId !== installId ||
    !agent ||
    agent.reachable === false ||
    (agent.targetProfile || agent.profile) !== targetProfile
  ) {
    return
  }

  return only(
    rows
      .get(agentKey(agent))
      ?.filter(
        row =>
          row.connection_id === connectionId && row.profile === targetProfile && sessionMatchesStoredId(row, sessionId)
      )
  )
}

// Never take a chat out of its own list for a destination hidden behind a disclosure.
function parentVisible(parent: SessionInfo, scope: LinkScope, foldedAgents: ReadonlySet<string>) {
  const key = sessionAgentKey(parent, scope.agents.owner)

  return (
    !foldedAgents.has(key) &&
    scope.expanded[key] !== false &&
    machineDisclosure(machineOrderKey(parent.connection_id), scope.expanded).open
  )
}

function resolveClaims(
  scope: LinkScope,
  roster: DesktopAgentRoster,
  hidden: readonly string[],
  links: readonly SessionLink[]
) {
  const rows = candidates(scope, hidden)

  const claims = new Map<SessionInfo, SessionInfo | null>()

  for (const link of links) {
    const parent = resolveEndpoint(link?.parent, roster, rows)
    const child = resolveEndpoint(link?.child, roster, rows)

    if (
      parent &&
      child &&
      parent !== child &&
      !scope.ambiguousIds.has(parent.id) &&
      !scope.ambiguousIds.has(child.id)
    ) {
      claims.set(child, claims.has(child) && claims.get(child) !== parent ? null : parent)
    }
  }

  return claims
}

function projectLinks(
  claims: ReadonlyMap<SessionInfo, SessionInfo | null>,
  scope: LinkScope,
  foldedAgents: ReadonlySet<string>
) {
  // Only nest under a standalone root. A cycle has none; conflicting claims never
  // depend on plugin load order. Remove a row only when its new home exists.
  const children = new Map<SessionInfo, SessionInfo[]>()
  const nested = new Set<SessionInfo>()

  for (const [child, parent] of claims) {
    if (parent && !claims.get(parent) && parentVisible(parent, scope, foldedAgents)) {
      const siblings = children.get(parent) ?? []
      siblings.push(child)
      children.set(parent, siblings)
      nested.add(child)
    }
  }

  return { children, nested }
}

export type SessionLinks = ReturnType<typeof projectLinks>

export function useSessionLinks({ agents, ambiguousIds, expanded, projects, searching }: LinkScope) {
  const links = useContributedLinks()
  const roster = useStore($fleetRoster)
  const hidden = useStore($hiddenSidebarAgents)

  return useMemo(() => {
    if (!roster || !links.length || searching) {
      return
    }

    const scope = { agents, ambiguousIds, expanded, projects, searching }
    const claims = resolveClaims(scope, roster, hidden, links)

    return (foldedAgents: ReadonlySet<string>) => projectLinks(claims, scope, foldedAgents)
  }, [agents, ambiguousIds, expanded, hidden, links, projects, roster, searching])
}
