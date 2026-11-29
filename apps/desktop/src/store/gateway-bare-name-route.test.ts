// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'

import type { DesktopConnectionsRegistry } from '@/global'
import { $connectionsRegistry } from '@/store/connection-registry-state'

import { bareProfileNameStaysLocal, setPrimaryGateway, setPrimaryGatewayConnectionId } from './gateway'

// The main process resolves a bare profile name against the APP-WIDE primary
// (desktop-profile.ts resolveDesktopConnectionRequest → connectionId null), so
// whether a bare name still means This device is the registry's answer, not
// this window's own primary socket's.

function registry(primaryKind: 'local' | 'remote'): DesktopConnectionsRegistry {
  return {
    version: 2,
    primary: primaryKind === 'local' ? 'local' : 'box',
    secureTokenStorage: false,
    connections: [
      { id: 'local', kind: 'local', label: 'This device' },
      { id: 'box', kind: 'remote', label: 'Box' }
    ]
  } as unknown as DesktopConnectionsRegistry
}

afterEach(() => {
  $connectionsRegistry.set(null)
  setPrimaryGateway(null)
})

describe('bareProfileNameStaysLocal', () => {
  it('is false under a remote app primary even when this window serves a local primary', () => {
    // A peer window opened on This device: its own socket is local.
    $connectionsRegistry.set(registry('remote'))
    setPrimaryGatewayConnectionId('local', 'local')

    expect(bareProfileNameStaysLocal()).toBe(false)
  })

  it('is true under a local app primary even while a remote is in front', () => {
    $connectionsRegistry.set(registry('local'))
    setPrimaryGatewayConnectionId('box', 'remote')

    expect(bareProfileNameStaysLocal()).toBe(true)
  })

  it('falls back to the window primary mode without a registry', () => {
    setPrimaryGatewayConnectionId(null, 'remote')
    expect(bareProfileNameStaysLocal()).toBe(false)

    setPrimaryGatewayConnectionId(null, 'local')
    expect(bareProfileNameStaysLocal()).toBe(true)

    setPrimaryGatewayConnectionId(null, null)
    expect(bareProfileNameStaysLocal()).toBe(true)
  })
})
