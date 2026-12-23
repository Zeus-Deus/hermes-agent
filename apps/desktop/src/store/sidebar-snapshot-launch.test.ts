// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { HermesConnection } from '@/global'
import type { SessionInfo } from '@/types/hermes'

const row = (id: string, profile: string): SessionInfo =>
  ({ id, last_active: 1_000, message_count: 1, profile, source: 'desktop', started_at: 1_000, title: id }) as SessionInfo

/** A fresh window: modules evaluate again, as on a launch. */
async function launch(launchOwner: { profile: string } | null, redesign = false) {
  vi.resetModules()
  window.hermesDesktop = { launchOwner } as never
  const snapshot = await import('./sidebar-snapshot')
  const session = await import('./session')
  const profile = await import('./profile')
  const { $shellChoice } = await import('./shell-variant')
  // The classic sidebar lists one profile; the redesign lists every profile's chats.
  $shellChoice.set(redesign)

  return { ...snapshot, ...session, ...profile }
}

beforeEach(async () => {
  window.localStorage.clear()
  const { saveSidebarSnapshot, sidebarSnapshotScopeKey } = await launch(null)
  saveSidebarSnapshot(sidebarSnapshotScopeKey('local', 'default'), [row('home-chat', 'default')])
  saveSidebarSnapshot(sidebarSnapshotScopeKey('local', 'work'), [row('work-chat', 'work')])
  saveSidebarSnapshot(sidebarSnapshotScopeKey('local', '__all__'), [row('any-chat', 'side')])
})

afterEach(() => {
  delete (window as { hermesDesktop?: unknown }).hermesDesktop
})

it('opens on the saved chats of the local profile it boots on, before any connection', async () => {
  const app = await launch({ profile: 'work' })
  app.installSidebarSnapshotBoot()

  expect(app.$sessions.get().map(chat => chat.id)).toEqual(['work-chat'])
  expect(app.$activeGatewayProfile.get()).toBe('work')
  expect(app.$openedOnSavedChats.get()).toBe(true)
})

it('opens on every profile\'s saved chats in the redesign', async () => {
  const app = await launch({ profile: 'work' }, true)
  app.installSidebarSnapshotBoot()

  expect(app.$sessions.get().map(chat => chat.id)).toEqual(['any-chat'])
  expect(app.$openedOnSavedChats.get()).toBe(true)
})

it('shows nothing early when the window may open on another machine', async () => {
  const app = await launch(null)
  app.installSidebarSnapshotBoot()

  expect(app.$sessions.get()).toEqual([])
  expect(app.$openedOnSavedChats.get()).toBe(false)
})

it('keeps the loading screen for a profile with no saved chats', async () => {
  const app = await launch({ profile: 'brand-new' })
  app.installSidebarSnapshotBoot()

  expect(app.$sessions.get()).toEqual([])
  expect(app.$openedOnSavedChats.get()).toBe(false)
})

it('drops the local chats if the window lands on another machine after all', async () => {
  const app = await launch({ profile: 'work' })
  app.installSidebarSnapshotBoot()
  expect(app.$sessions.get()).toHaveLength(1)
  app.setConnection({
    baseUrl: 'https://office.example',
    connectionId: 'office',
    mode: 'remote',
    profile: 'work'
  } as unknown as HermesConnection)

  expect(app.$sessions.get()).toEqual([])
})
