import { describe, expect, it } from 'vitest'

import {
  pathForRegistryBackendRequest,
  type RegistryBackendRequestScope,
  resolveProfileBackendRoute
} from './connection-config'
import type { ConnectionRegistry, RegistryConnection, ResolvedConnectionDescriptor } from './connection-registry'
import { reuseMatchingPrimaryRemoteBackend, reuseMatchingPrimarySshBackend } from './connection-registry'
import { joinPrimaryBoot, primaryBootRequest } from './primary-boot-join'
import { connectPrimaryRemote } from './primary-remote-startup'
import { ensureRegistryLocalBackend } from './registry-local-backend'

interface LiveDescriptor extends ResolvedConnectionDescriptor {
  baseUrl: string
  wsUrl: string
}

function registryFor(source: RegistryConnection): ConnectionRegistry {
  return {
    version: 2,
    primary: source.id,
    launchMode: 'primary',
    lastUsed: source.id,
    connections: [{ id: 'local', kind: 'local', label: 'This device' }, source]
  }
}

function unexpectedDial(): never {
  throw new Error('Expected to use the primary')
}

async function primaryFor(kind: 'ssh' | 'url' | 'cloud', owner: string, label: string, globalRemote: boolean) {
  const registered = kind === 'ssh' && label === 'default'
  const connection = await connectPrimaryRemote({
    baseUrl: 'https://gateway.example',
    wsUrl: 'wss://gateway.example/api/ws',
    token: null,
    remoteKind: kind,
    source: registered ? 'registry' : 'profile',
    ...(kind === 'ssh'
      ? { ssh: { remoteProfile: owner, effectiveConfigFingerprint: 'same-route' } }
      : { remoteProfile: owner })
  }, {
    profile: label,
    restoreRememberedProfile: () => false,
    assertCurrentAttempt: () => undefined,
    advanceBootProgress: async () => undefined,
    waitForRemote: async () => undefined,
    readProfiles: unexpectedDial,
    onProfileRestored: unexpectedDial,
    updateBootProgress: () => undefined,
    logs: () => [],
    windowState: () => ({})
  })

  const resolveRoute = (key: string) => resolveProfileBackendRoute(key, {
    primaryProfile: label, primaryRemoteActive: true, globalRemote, profileRemoteOverride: !registered && key === label
  })

  const join = async (key: string) => {
    const route = resolveRoute(key)
    expect(route.backend).toBe('primary')

    const joined = await joinPrimaryBoot(primaryBootRequest(key, label), route, {
      primaryKey: () => label, resolveRoute, start: async () => connection
    })

    return joined.descriptor
  }

  if (registered) {
    const source: RegistryConnection = {
      id: 'pinned', kind: 'ssh', label: 'Pinned', host: 'gateway.example', remoteProfile: owner
    }

    const primary = await reuseMatchingPrimarySshBackend({
      connectionId: source.id, registry: registryFor(source), source, profile: label,
      effectiveFingerprint: async () => 'same-route', ensurePrimary: () => join(label)
    })

    expect(primary).toMatchObject({ sharedPrimary: true, profile: label })

    return { descriptor: { ...primary, profile: label, remoteProfile: primary?.ssh?.remoteProfile }, join }
  }

  const descriptor: RegistryBackendRequestScope = await ensureRegistryLocalBackend({
    assertCanStart: () => undefined,
    backendPool: new Map(),
    delegate: key => join(String(key)),
    dialForcedLocal: unexpectedDial,
    globalRemote: () => globalRemote,
    localProfileExists: () => true,
    logSpawnFailure: unexpectedDial,
    newEntry: unexpectedDial,
    profileRemoteOverride: key => key === label
  }, label, { passive: false })

  return { descriptor, join }
}

describe('primary-remote descriptor reuse keeps profile scope', (): void => {
  it.each([
    ['ssh', 'default', true],
    ['url', 'default', false],
    ['cloud', 'default', false],
    ['url', 'work', true],
    ['cloud', 'work', true],
    ['ssh', 'work', true]
  ] as const)('keeps %s settings on the owner of %s (global remote: %s)', async (kind, label, globalRemote) => {
    for (const owner of ['editor', 'current']) {
      const { descriptor, join } = await primaryFor(kind, owner, label, globalRemote)

      const pathFor = (path: string, method = 'GET', body?: unknown) =>
        pathForRegistryBackendRequest(path, label, descriptor, method, body)

      const rider = await join('guest')
      const exact = `/api/config?profile=${label}&exact_profile=true`
      const shared = { ...descriptor, sharedRemote: true }

      expect(pathForRegistryBackendRequest('/api/config', 'guest', rider, 'PUT')).toBe('/api/config?profile=guest')
      expect(pathForRegistryBackendRequest('/api/config', label, shared)).toBe(`/api/config?profile=${label}`)
      expect(pathFor('/api/config?profile=other')).toBe('/api/config?profile=other')
      expect(pathFor(exact, 'PUT')).toBe(exact)
      expect(pathFor(`/api/skills?profile=${label}`)).toBe(`/api/skills?profile=${label}`)
      expect(pathFor('/api/skills')).toBe(globalRemote ? `/api/skills?profile=${label}` : '/api/skills')

      const settings = [
        () => pathFor('/api/config'),
        () => pathFor(`/api/config?profile=${label}`, 'PUT'),
        () => pathFor('/api/model/auxiliary'),
        () => pathFor('/api/model/info'),
        () => pathFor('/api/model/options'),
        () => pathFor('/api/model/set', 'POST', { scope: 'main' }),
        ...['proactivity', 'vision', '', '__reset__'].map(task =>
          () => pathFor('/api/model/set', 'POST', { scope: 'auxiliary', task }))
      ]

      for (const request of settings) {
        if (owner === 'current') {
          expect.soft(request).toThrow(/current/)
        } else {
          expect.soft(request()).toMatch(/\?profile=editor$/)
        }
      }

      for (const [action, method] of [
        ['check', 'POST'], ['feed', 'POST'], ['item/memory', 'GET'], ['item/source', 'GET'], ['item/dismiss', 'POST']
      ]) {
        const path = `/api/cron/discovery/${action}`
        expect.soft(pathFor(`${path}?profile=${label}`, method)).toBe(`${path}?profile=${owner}`)
      }
    }
  })

  it.each(['remote', 'cloud'] as const)(
    'reuses %s identity and routes each caller without mutating the primary',
    async (kind: 'remote' | 'cloud'): Promise<void> => {
      const source: RegistryConnection = {
        id: 'shared',
        kind,
        label: 'Shared',
        url: 'https://gateway.example',
        authMode: 'token'
      }

      const registry: ConnectionRegistry = registryFor(source)

      const descriptor: LiveDescriptor = {
        mode: 'remote',
        remoteKind: kind === 'remote' ? 'url' : 'cloud',
        baseUrl: source.url!,
        wsUrl: 'wss://gateway.example/ws?ticket=live',
        authMode: 'token'
      }

      const profiles: Array<null | string | undefined> = []

      for (const profile of ['acme', 'research', null]) {
        const result = await reuseMatchingPrimaryRemoteBackend({
          connectionId: source.id,
          profile,
          registry,
          source,
          ensurePrimary: async (requested: null | string | undefined): Promise<LiveDescriptor> => {
            profiles.push(requested)

            return descriptor
          }
        })

        expect(result).toMatchObject({
          ...descriptor,
          profile: profile ?? 'default',
          connectionId: source.id
        })

        if (!result) {
          throw new Error('Expected a reused descriptor')
        }

        expect(pathForRegistryBackendRequest('/api/skills', result.profile, result)).toBe(
          `/api/skills?profile=${profile ?? 'default'}`
        )
        expect(pathForRegistryBackendRequest('/api/skills?profile=explicit', result.profile, result)).toBe(
          '/api/skills?profile=explicit'
        )
      }

      expect(profiles).toEqual(['acme', 'research', null])
      expect(descriptor).not.toHaveProperty('sharedRemote')
      expect(descriptor).not.toHaveProperty('profile')
      expect(pathForRegistryBackendRequest('/api/skills', 'acme', { sharedRemote: false, remoteProfile: null })).toBe(
        '/api/skills'
      )
    }
  )

  it('does not boot ineligible primaries or reuse a different live identity', async (): Promise<void> => {
    const source: RegistryConnection = {
      id: 'shared',
      kind: 'remote',
      label: 'Shared',
      url: 'https://gateway.example',
      authMode: 'token',
      token: 'right-account'
    }

    const registry: ConnectionRegistry = registryFor(source)
    let calls: number = 0

    const descriptor: LiveDescriptor = {
      mode: 'remote',
      remoteKind: 'url',
      baseUrl: 'https://gateway.example',
      wsUrl: 'wss://gateway.example/ws',
      authMode: 'token',
      token: 'wrong-account',
      headers: {}
    }

    const ensurePrimary = async (): Promise<LiveDescriptor> => {
      calls += 1

      return descriptor
    }

    for (const candidate of [
      { source, connectionId: 'secondary' },
      { source: { ...source, kind: 'local' as const }, connectionId: source.id },
      { source: { ...source, kind: 'ssh' as const }, connectionId: source.id }
    ]) {
      expect(
        await reuseMatchingPrimaryRemoteBackend({ ...candidate, profile: 'acme', registry, ensurePrimary })
      ).toBeNull()
    }

    expect(calls).toBe(0)
    expect(
      await reuseMatchingPrimaryRemoteBackend({
        source,
        connectionId: source.id,
        profile: 'acme',
        registry,
        ensurePrimary
      })
    ).toBeNull()
    expect(calls).toBe(1)
  })
})
