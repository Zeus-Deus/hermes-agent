import './portal-sidebar.css'

import { atom, SESSION_LINKS_AREA, type SessionLink } from '@hermes/plugin-sdk'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'

import { StableNavigateProvider } from '@/app/stable-navigate'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { createPluginContext } from '@/contrib/plugin'
import { $pluginRecords } from '@/contrib/plugins-store'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $botMeta } from '@/plugins/hermes-bots/data'
import { ID as BOT_MODE_ID } from '@/plugins/hermes-bots/shared'
import { $botSections } from '@/plugins/hermes-bots/user-sections'
import { $hiddenSidebarAgents, $portalAgentChatOrder, $sidebarAgentExpanded } from '@/store/agent-sidebar-preferences'
import { $fleetRoster } from '@/store/fleet-roster'
import { $selectedStoredSessionId, $sessions } from '@/store/session'
import { $sessionTiles, clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { stubMenuDomApis } from '@/test/jsdom'
import { makeSessionInfo } from '@/test/session-info'

import { PortalSidebar } from './portal-sidebar'

const parent = {
  connectionId: 'local',
  installId: 'one',
  profile: 'default',
  targetProfile: 'default',
  sessionId: 'main'
}
const child = { connectionId: 'remote', installId: 'two', profile: 'alias', targetProfile: 'work', sessionId: 'root' }
const main = makeSessionInfo({ connection_id: 'local', profile: 'default', id: 'main', title: 'Planning' })
const worker = makeSessionInfo({
  connection_id: 'remote',
  profile: 'work',
  _lineage_root_id: 'root',
  id: 'tip',
  title: 'Research',
  unread: true
})
const noop = () => {}
const disposers: (() => void)[] = []

function mount() {
  stubMenuDomApis()
  $fleetRoster.set({
    primaryConnectionId: 'local',
    agents: [parent, child].map(({ connectionId, profile, targetProfile }) => ({
      connectionId,
      profile,
      targetProfile,
      connectionLabel: connectionId,
      connectionKind: 'remote',
      handle: profile
    })),
    sources: [parent, child].map(({ connectionId, installId }) => ({
      connectionId,
      installId,
      kind: 'remote',
      label: connectionId,
      reachable: true
    }))
  })
  $sessions.set([main, worker])
  const resume = vi.fn()
  const { container } = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <StableNavigateProvider>
          <RootTooltipProvider>
            <SidebarProvider>
              <PortalSidebar
                currentView="chat"
                onArchiveSession={noop}
                onBranchSession={noop}
                onDeleteSession={noop}
                onLoadMoreSessions={noop}
                onManageCronJob={noop}
                onNavigate={noop}
                onNewSessionInWorkspace={noop}
                onNewSessionSplit={noop}
                onResumeSession={resume}
                onRetrySessions={noop}
                onTriggerCronJob={async () => {}}
              />
            </SidebarProvider>
          </RootTooltipProvider>
        </StableNavigateProvider>
      </MemoryRouter>
    </QueryClientProvider>
  )
  const links = atom<readonly SessionLink[]>([])
  const ctx = createPluginContext('test-links', dispose => disposers.push(dispose))
  act(() => {
    ctx.register({ id: 'links', area: SESSION_LINKS_AREA, data: { links } })
  })

  return { container, links, resume }
}

afterEach(() => {
  cleanup()
  disposers.splice(0).forEach(dispose => dispose())
  $sessions.set([])
  $fleetRoster.set(null)
  $selectedStoredSessionId.set(null)
  $sessionTiles.set([])
  clearAllSessionStates()
  $sidebarAgentExpanded.set({})
  $hiddenSidebarAgents.set([])
  $portalAgentChatOrder.set({})
})

it('nests a live native row across owners, retaining its route, status and independent disclosure', () => {
  const { container, links, resume } = mount()
  const owner = (title: string) => screen.getByText(title).closest('[data-slot="agent-group"]')
  expect(SESSION_LINKS_AREA).toBe('sessionList.links')
  expect(owner('Planning')).not.toBe(owner('Research'))
  act(() => links.set([{ parent, child }]))
  expect(owner('Planning')).toBe(owner('Research'))
  const row = screen.getByText('Research').closest('[data-linked-role="child"]')!
  expect(row.querySelector('[data-state="unread"]')).toBeTruthy()
  const toggle = container.querySelector('[data-slot="session-links-toggle"]')!
  fireEvent.click(toggle)
  expect(screen.queryByText('Research')).toBeNull()
  expect(resume).not.toHaveBeenCalled()
  fireEvent.click(toggle)
  fireEvent.click(screen.getByText('Research'))
  expect(resume).toHaveBeenCalledWith('tip', worker)
  act(() => $selectedStoredSessionId.set('tip'))
  expect(screen.getByText('Research').closest('.portal-session-row')?.getAttribute('aria-current')).toBe('page')
  act(() => disposers.splice(0).forEach(dispose => dispose()))
  expect(owner('Planning')).not.toBe(owner('Research'))
  expect($sessions.get()).toEqual([main, worker])
})

it('keeps a status slot and merge icon on linked chats after they are read', () => {
  const { links } = mount()
  act(() => links.set([{ parent, child }]))
  const mark = () => screen.getByText('Research').closest('.portal-session-row')!.querySelector('.portal-row-mark')!

  expect(mark().getAttribute('data-state')).toBe('unread')
  expect(mark().nextElementSibling?.classList.contains('codicon-git-merge')).toBe(true)
  const display = getComputedStyle(mark()).display
  expect(display).not.toBe('none')

  act(() => $sessions.set([main, { ...worker, unread: false }]))
  expect(mark().getAttribute('data-state')).toBe('idle')
  expect(mark().childElementCount).toBe(0)
  expect(getComputedStyle(mark()).display).toBe(display)
  expect(mark().nextElementSibling?.classList.contains('codicon-git-merge')).toBe(true)
})

it('keeps a selected nested chat in view instead of scrolling to its offscreen owner', () => {
  const { links, resume } = mount()
  const owner = screen.getByText('Research').closest('[data-slot="agent-group"]')!
  const heading = owner.querySelector<HTMLElement>('[data-slot="agent-heading"]')!
  const scroller = owner.closest<HTMLElement>('.portal-section-scroll')!
  scroller.style.overflowY = 'auto'
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 300, 300)
  heading.getBoundingClientRect = () => new DOMRect(0, 600, 300, 40)

  act(() => links.set([{ parent, child }]))
  const row = screen.getByText('Research').closest<HTMLElement>('.portal-session-row')!
  row.getBoundingClientRect = () => new DOMRect(0, 100, 300, 40)
  fireEvent.click(row)
  expect(resume).toHaveBeenCalledWith('tip', worker)
  act(() => $selectedStoredSessionId.set('tip'))
  expect(owner.getAttribute('aria-current')).toBe('true')
  expect(row.getAttribute('aria-current')).toBe('page')
  expect(scroller.scrollTop).toBe(0)

  act(() => $selectedStoredSessionId.set('main'))
  act(() => links.set([]))
  act(() => $selectedStoredSessionId.set('tip'))
  expect(scroller.scrollTop).toBeGreaterThan(0)
})

it('opens an unselected linked chat in a tab on its own machine, without persisting an arrangement', () => {
  const { links } = mount()
  act(() =>
    links.set([
      { parent, child },
      { parent, child }
    ])
  )
  const button = screen.getByText('Research')
  fireEvent.keyDown(button, { key: 'ArrowUp', altKey: true })
  expect($portalAgentChatOrder.get()).toEqual({})
  fireEvent.click(button, { ctrlKey: true })
  expect($sessionTiles.get()).toMatchObject([
    { storedSessionId: 'tip', ownerRoute: { connectionId: 'remote', profile: 'work' } }
  ])
})

it('leaves cyclic, conflicting and malformed links flat, including conflicts between plugins', () => {
  const { container, links } = mount()
  const other = { ...parent, sessionId: 'other' }
  act(() => $sessions.set([main, worker, { ...main, id: 'other', title: 'Other' }]))
  const flat = () => {
    expect(container.querySelectorAll('[data-linked-role]')).toHaveLength(0)
    expect(container.querySelectorAll('.portal-session-item')).toHaveLength(3)
  }
  act(() =>
    links.set([
      { parent, child },
      { parent: child, child: parent }
    ])
  )
  flat()
  act(() => links.set([{ parent, child: { ...child, sessionId: undefined } } as unknown as SessionLink]))
  flat()
  const ctx = createPluginContext('another', dispose => disposers.push(dispose))
  act(() => {
    links.set([{ parent, child }])
    ctx.register({ id: 'links', area: SESSION_LINKS_AREA, data: { links: atom([{ parent: other, child }]) } })
  })
  flat()
})

it('restores a child when its parent is hidden, unavailable, stale or not in the window', () => {
  const { container, links } = mount()
  const standalone = () => {
    expect(container.querySelector('[data-linked-role]')).toBeNull()
    expect(screen.getByText('Research')).toBeTruthy()
  }
  for (const mismatch of [
    { installId: 'wrong' },
    { profile: 'work' },
    { targetProfile: 'alias' },
    { connectionId: 'local' }
  ]) {
    act(() => links.set([{ parent, child: { ...child, ...mismatch } }]))
    standalone()
  }
  act(() => links.set([{ parent, child }]))
  expect(container.querySelector('[data-linked-role="child"]')).toBeTruthy()
  act(() => $sessions.set([worker]))
  standalone()
  act(() => $sessions.set([main, worker, { ...main, id: 'tip', title: 'Twin' }]))
  standalone()
  act(() => $sessions.set([main, worker]))
  act(() => $hiddenSidebarAgents.set([JSON.stringify([null, 'default'])]))
  standalone()
  act(() => $hiddenSidebarAgents.set([]))
  const roster = $fleetRoster.get()!
  act(() => $fleetRoster.set({ ...roster, sources: [...roster.sources, { ...roster.sources[0], installId: 'stale' }] }))
  standalone()
  act(() => $fleetRoster.set({ ...roster, sources: roster.sources.map(source => ({ ...source, reachable: false })) }))
  standalone()
})

function mountWaitingChild() {
  const { links } = mount()
  const owner = screen.getByText('Research').closest('[data-slot="agent-group"]')!
  act(() => {
    publishSessionState('rt-tip', { ...createClientSessionState('tip'), busy: true, needsInput: true })
    links.set([{ parent, child }])
  })
  const waiting = () =>
    screen.getByText('Research').closest('.portal-session-row')!.querySelector('[data-state="needs-input"]')

  return { owner, waiting }
}

it('keeps a waiting child with its owner while the parent agent or machine is folded', () => {
  const { owner, waiting } = mountWaitingChild()
  const button = screen.getByText('Research').closest('button')!
  expect(button.textContent).toContain('alias · remote')
  expect(button.getAttribute('aria-label')).toContain('alias · remote')
  expect(waiting()?.closest('[data-linked-role="child"]')).toBeTruthy()

  for (const key of [
    [null, 'default'],
    ['gateway', 'local'],
    ['gateway', null]
  ]) {
    act(() => $sidebarAgentExpanded.set({ [JSON.stringify(key)]: false }))
    expect(screen.queryByText('Planning')).toBeNull()
    expect(waiting()?.closest('[data-slot="agent-group"]')).toBe(owner)
    act(() => $sidebarAgentExpanded.set({}))
    expect(waiting()?.closest('[data-linked-role="child"]')).toBeTruthy()
  }
  expect($portalAgentChatOrder.get()).toEqual({})
})

it('keeps a waiting child with its owner while the parent’s Bot Mode section is folded', () => {
  const records = $pluginRecords.get()
  disposers.push(() => {
    $pluginRecords.set(records)
    $botSections.set([])
    $botMeta.set({})
  })
  $pluginRecords.set({
    ...records,
    [BOT_MODE_ID]: { id: BOT_MODE_ID, name: 'Bots', kind: 'bundled', status: 'loaded' }
  })
  $botSections.set([{ id: 'ops', name: 'Operations' }])
  $botMeta.set({ 'local::default': { sectionId: 'ops' } })
  const { owner, waiting } = mountWaitingChild()
  const section = screen.getByRole('button', { name: 'Operations' })
  expect(waiting()?.closest('[data-linked-role="child"]')).toBeTruthy()
  fireEvent.click(section)
  expect(screen.queryByText('Planning')).toBeNull()
  expect(waiting()?.closest('[data-slot="agent-group"]')).toBe(owner)
  fireEvent.click(section)
  expect(waiting()?.closest('[data-linked-role="child"]')).toBeTruthy()
})

it('keeps linked siblings reachable past the fold and out of keyboard reorders', () => {
  const { container, links } = mount()
  const sibling = { ...main, id: 'sibling', title: 'Review', last_active: 200 }
  const recent = Array.from({ length: 5 }, (_, i) => ({
    ...main,
    id: `recent-${i}`,
    title: `Recent ${i}`,
    last_active: 150 - i
  }))
  act(() => {
    $sessions.set([sibling, ...recent, main, worker])
    links.set([
      { parent, child },
      { parent, child: { ...parent, sessionId: sibling.id } }
    ])
  })
  const group = container.querySelector('[data-slot="session-links-group"]')!
  expect(group.querySelectorAll('[data-linked-role="child"]')).toHaveLength(2)
  fireEvent.keyDown(screen.getByText('Planning'), { key: 'ArrowUp', altKey: true })
  fireEvent.keyDown(screen.getByText('Review'), { key: 'ArrowDown', altKey: true })
  expect($portalAgentChatOrder.get()).toEqual({})
  fireEvent.keyDown(screen.getByText('Recent 0'), { key: 'ArrowDown', altKey: true })
  const [order] = Object.values($portalAgentChatOrder.get())
  expect(order.ids).toEqual(['sibling', 'recent-1', 'recent-0', 'recent-2', 'recent-3', 'recent-4', 'main'])
})

it('does not group explicitly archived rows or chats with no captured connection', () => {
  const { container, links } = mount()
  act(() => {
    links.set([{ parent, child }])
    $sessions.set([{ ...main, connection_id: undefined }, worker])
  })
  expect(container.querySelector('[data-linked-role]')).toBeNull()
  expect(screen.getByText('Research')).toBeTruthy()
  act(() => $sessions.set([{ ...main, archived: true }, worker]))
  expect(container.querySelector('[data-linked-role]')).toBeNull()
  expect(screen.getByText('Research')).toBeTruthy()
})
