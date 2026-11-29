import { atom } from 'nanostores'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Picking a profile must stay on the source the user is LOOKING at. $profiles
// is the active gateway's list, so a pick made while a registry source is live
// names one of THAT source's profiles. Routing it through the profile-only
// path resolved the descriptor with a bare name, which the main process
// answers against the primary — the gateway snapped back home and the pick
// looked like it never took. Default on the explicit `local` source is the
// exception: that name is also the window primary's profile key, so the
// profile-only door would activate a remote-primary VPS.

const ensureGatewayForProfile = vi.fn(async (_profile: string, _options?: { signal?: AbortSignal }) => undefined)

const ensureGatewayForAgent = vi.fn(
  async (_connectionId: null | string, _profile: string, _options?: { signal?: AbortSignal }) => true
)

const openGatewayForProfile = vi.fn(async (_profile: string) => undefined)
const activeGatewayConnectionId = vi.fn<() => null | string>(() => null)
// false = the window primary is a known remote, so a bare name rides it.
const bareProfileNameStaysLocal = vi.fn<() => boolean>(() => true)
const $gateway = atom<unknown>({ id: 'live-socket' })
const resetStarmapGraph = vi.fn()

vi.mock('@/store/gateway', () => ({
  $gateway,
  activeGatewayConnectionId,
  // Activation now verifies the socket's route before publishing the profile.
  activeGatewayProfileKey: () => ensureGatewayForProfile.mock.lastCall?.[0] ?? $activeGatewayProfile.get(),
  bareProfileNameStaysLocal,
  ensureGatewayForAgent,
  ensureGatewayForProfile,
  openGatewayForProfile
}))
vi.mock('@/hermes', () => ({
  getProfiles: vi.fn(async () => ({ profiles: [] })),
  setApiRequestProfile: vi.fn()
}))
vi.mock('@/lib/query-client', () => ({ invalidateProfileScopedQueries: vi.fn() }))
vi.mock('@/store/starmap', () => ({ reloadOpenStarmapGraph: vi.fn(), resetStarmapGraph }))

const {
  $activeGatewayProfile,
  $newChatConnectionId,
  $newChatProfile,
  activatePinnedNewChatProfile,
  newSessionInProfile,
  pinNewChatProfile,
  resolveActiveSourceOwnerRoute,
  selectProfile
} = await import('./profile')

const { _resetForegroundPickForTests, claimForegroundPick } = await import('./foreground-pick')

beforeEach(() => {
  _resetForegroundPickForTests()
  ensureGatewayForProfile.mockReset()
  ensureGatewayForProfile.mockImplementation(async () => undefined)
  // Reset, not clear: a supersede test's queued once-implementation must not
  // leak into the next test when its expectation fails first.
  ensureGatewayForAgent.mockReset()
  ensureGatewayForAgent.mockImplementation(async () => true)
  activeGatewayConnectionId.mockReset()
  activeGatewayConnectionId.mockReturnValue(null)
  bareProfileNameStaysLocal.mockReset()
  bareProfileNameStaysLocal.mockReturnValue(true)
  $gateway.set({ id: 'live-socket' })
  $activeGatewayProfile.set('default')
  // resolveConnectionForAgent is best-effort; without a bridge it resolves
  // null and the previous descriptor stays, which is fine here.
  ;(globalThis as { window?: unknown }).window = {}
})

describe('selectProfile', () => {
  it('activates the pick on the live registry source, not the primary', async () => {
    activeGatewayConnectionId.mockReturnValue('mini')

    selectProfile('researcher')

    await vi.waitFor(() => expect(ensureGatewayForAgent).toHaveBeenCalledWith('mini', 'researcher', expect.anything()))
    expect(ensureGatewayForProfile).not.toHaveBeenCalled()
  })

  it('keeps the legacy profile-only path when the primary is live', async () => {
    activeGatewayConnectionId.mockReturnValue(null)

    selectProfile('ops')

    await vi.waitFor(() => expect(ensureGatewayForProfile).toHaveBeenCalledWith('ops', expect.anything()))
    expect(ensureGatewayForAgent).not.toHaveBeenCalled()
  })

  it('keeps the legacy profile-only path on the explicit local source under a local primary', async () => {
    activeGatewayConnectionId.mockReturnValue('local')

    selectProfile('override-profile')

    await vi.waitFor(() => expect(ensureGatewayForProfile).toHaveBeenCalledWith('override-profile', expect.anything()))
    expect(ensureGatewayForAgent).not.toHaveBeenCalled()
  })

  // A bare name on a desktop whose registry primary is remote resolves to that
  // remote, which then serves (or 404s) a This-device profile. Electron's
  // explicit `local` route already honours a per-profile remote override.
  it('keeps a named pick on the explicit local source under a remote primary', async () => {
    activeGatewayConnectionId.mockReturnValue('local')
    bareProfileNameStaysLocal.mockReturnValue(false)

    selectProfile('override-profile')

    await vi.waitFor(() =>
      expect(ensureGatewayForAgent).toHaveBeenCalledWith('local', 'override-profile', expect.anything())
    )
    expect(ensureGatewayForProfile).not.toHaveBeenCalled()
  })

  it('keeps Default on the explicit local source instead of the window primary', async () => {
    activeGatewayConnectionId.mockReturnValue('local')

    selectProfile('default')

    await vi.waitFor(() => expect(ensureGatewayForAgent).toHaveBeenCalledWith('local', 'default', expect.anything()))
    expect(ensureGatewayForProfile).not.toHaveBeenCalled()
  })
})

// Rapid rail clicks: only the newest pick may move the window. A slow dial for
// an earlier pick must neither block the newer one behind the switch mutex nor
// publish its profile when it finally resolves.
describe('selectProfile supersede', () => {
  it('drops an earlier pick whose dial resolves after a newer pick landed', async () => {
    activeGatewayConnectionId.mockReturnValue('local')
    bareProfileNameStaysLocal.mockReturnValue(false)

    let releaseB: ((value: boolean) => void) | undefined
    let signalB: AbortSignal | undefined

    ensureGatewayForAgent.mockImplementationOnce(
      (_connectionId: null | string, _profile: string, options?: { signal?: AbortSignal }) => {
        signalB = options?.signal

        return new Promise<boolean>(resolve => {
          releaseB = resolve
        })
      }
    )

    selectProfile('b')
    await vi.waitFor(() => expect(ensureGatewayForAgent).toHaveBeenCalledWith('local', 'b', expect.anything()))

    try {
      selectProfile('c')
      await vi.waitFor(() => expect(ensureGatewayForAgent).toHaveBeenCalledWith('local', 'c', expect.anything()))
      await vi.waitFor(() => expect($activeGatewayProfile.get()).toBe('c'))
      expect(signalB?.aborted).toBe(true)
    } finally {
      releaseB?.(true)
    }

    await new Promise(resolve => setTimeout(resolve, 0))

    expect($activeGatewayProfile.get()).toBe('c')
  })

  it('never dials a pick that was superseded while it waited for the switch mutex', async () => {
    activeGatewayConnectionId.mockReturnValue('local')
    bareProfileNameStaysLocal.mockReturnValue(false)

    let releaseA: ((value: boolean) => void) | undefined

    ensureGatewayForAgent.mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          releaseA = resolve
        })
    )

    selectProfile('a')
    await vi.waitFor(() => expect(ensureGatewayForAgent).toHaveBeenCalledWith('local', 'a', expect.anything()))

    try {
      selectProfile('b')
      selectProfile('c')

      await vi.waitFor(() => expect($activeGatewayProfile.get()).toBe('c'))
    } finally {
      releaseA?.(true)
    }

    await new Promise(resolve => setTimeout(resolve, 0))

    expect(ensureGatewayForAgent.mock.calls.map(call => call[1])).not.toContain('b')
    expect($activeGatewayProfile.get()).toBe('c')
  })
})

// The legacy profile-only door (a named This-device pick under a local
// primary) is supersedable too: a hung dial there held the switch mutex, so
// the newer pick waited out the timeout and the older one landed afterwards.
describe('selectProfile supersede on the legacy profile door', () => {
  it('lands the newer pick while the older dial hangs, and the older one never publishes', async () => {
    activeGatewayConnectionId.mockReturnValue('local')

    let releaseB: (() => void) | undefined
    let signalB: AbortSignal | undefined

    ensureGatewayForProfile.mockImplementationOnce((_profile: string, options?: { signal?: AbortSignal }) => {
      signalB = options?.signal

      return new Promise<undefined>(resolve => {
        releaseB = () => resolve(undefined)
      })
    })

    selectProfile('b')
    await vi.waitFor(() => expect(ensureGatewayForProfile).toHaveBeenCalledWith('b', expect.anything()))

    try {
      selectProfile('c')
      await vi.waitFor(() => expect($activeGatewayProfile.get()).toBe('c'))
      expect(signalB?.aborted).toBe(true)
    } finally {
      releaseB?.()
    }

    await new Promise(resolve => setTimeout(resolve, 0))

    expect($activeGatewayProfile.get()).toBe('c')
  })
})

// A superseder that pins no draft of its own (re-selecting the pair that is
// still live) must not leave the next New chat owned by the abandoned pick.
describe('selectProfile superseded without a newer draft', () => {
  it('hands the draft back to the live pair', async () => {
    activeGatewayConnectionId.mockReturnValue('local')
    bareProfileNameStaysLocal.mockReturnValue(false)
    $activeGatewayProfile.set('a')

    let releaseB: ((value: boolean) => void) | undefined

    ensureGatewayForAgent.mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          releaseB = resolve
        })
    )

    selectProfile('b')
    await vi.waitFor(() => expect(ensureGatewayForAgent).toHaveBeenCalledWith('local', 'b', expect.anything()))
    expect($newChatProfile.get()).toBe('b')

    try {
      // Stand-in for selectConnection's live-pair branch, which claims the
      // foreground slot and activates nothing (store/connections.ts).
      claimForegroundPick()

      expect($newChatProfile.get()).toBe('a')
      expect($newChatConnectionId.get()).toBe('local')
    } finally {
      releaseB?.(true)
    }

    await new Promise(resolve => setTimeout(resolve, 0))

    expect($activeGatewayProfile.get()).toBe('a')
  })

  it('leaves a newer pick its own draft', async () => {
    activeGatewayConnectionId.mockReturnValue('local')
    bareProfileNameStaysLocal.mockReturnValue(false)

    let releaseB: ((value: boolean) => void) | undefined

    ensureGatewayForAgent.mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          releaseB = resolve
        })
    )

    selectProfile('b')
    await vi.waitFor(() => expect(ensureGatewayForAgent).toHaveBeenCalledWith('local', 'b', expect.anything()))

    try {
      selectProfile('c')
      expect($newChatProfile.get()).toBe('c')
      await vi.waitFor(() => expect($activeGatewayProfile.get()).toBe('c'))
    } finally {
      releaseB?.(true)
    }

    expect($newChatProfile.get()).toBe('c')
  })
})

describe('newSessionInProfile', () => {
  it('opens the new chat on the live registry source', async () => {
    activeGatewayConnectionId.mockReturnValue('mini')

    newSessionInProfile('designer')

    await vi.waitFor(() => expect(ensureGatewayForAgent).toHaveBeenCalledWith('mini', 'designer', expect.anything()))
    expect(ensureGatewayForProfile).not.toHaveBeenCalled()
  })

  it('keeps the legacy profile-only path for a named new chat on local under a local primary', async () => {
    activeGatewayConnectionId.mockReturnValue('local')

    newSessionInProfile('override-profile')

    await vi.waitFor(() => expect(ensureGatewayForProfile).toHaveBeenCalledWith('override-profile', expect.anything()))
    expect(ensureGatewayForAgent).not.toHaveBeenCalled()
  })

  it('opens a named new chat on the explicit local source under a remote primary', async () => {
    activeGatewayConnectionId.mockReturnValue('local')
    bareProfileNameStaysLocal.mockReturnValue(false)

    newSessionInProfile('override-profile')

    await vi.waitFor(() =>
      expect(ensureGatewayForAgent).toHaveBeenCalledWith('local', 'override-profile', expect.anything())
    )
    expect(ensureGatewayForProfile).not.toHaveBeenCalled()
  })

  it('opens a Default new chat on the explicit local source, not the window primary', async () => {
    activeGatewayConnectionId.mockReturnValue('local')

    newSessionInProfile('default')

    await vi.waitFor(() => expect(ensureGatewayForAgent).toHaveBeenCalledWith('local', 'default', expect.anything()))
    expect(ensureGatewayForProfile).not.toHaveBeenCalled()
  })
})

describe('selectProfile startup preference (#79886)', () => {
  const rememberProfile = vi.fn(async (name: null | string) => ({ profile: name }))

  beforeEach(() => {
    rememberProfile.mockClear()

    const getConnection = vi.fn(async () => ({ mode: 'local' }))

    const getConnectionConfig = vi.fn(async () => ({ mode: 'local' }))

    ;(globalThis as { window?: unknown }).window = {
      hermesDesktop: {
        getConnection,
        getConnectionConfig,
        profile: { remember: rememberProfile }
      }
    }
  })

  it('remembers the selected workspace for the next Desktop launch', async () => {
    activeGatewayConnectionId.mockReturnValue(null)

    selectProfile('tilly')

    await vi.waitFor(() => expect(rememberProfile).toHaveBeenCalledWith('tilly'))
    expect(ensureGatewayForProfile).toHaveBeenCalledWith('tilly', expect.anything())
  })

  it('waits for gateway activation before replacing the startup preference', async () => {
    let resolveGateway!: () => void

    activeGatewayConnectionId.mockReturnValue(null)
    ensureGatewayForProfile.mockImplementationOnce(
      () =>
        new Promise<undefined>(resolve => {
          resolveGateway = () => resolve(undefined)
        })
    )

    selectProfile('tilly')
    await vi.waitFor(() => expect(ensureGatewayForProfile).toHaveBeenCalledWith('tilly', expect.anything()))
    expect(rememberProfile).not.toHaveBeenCalled()

    resolveGateway()

    await vi.waitFor(() => expect(rememberProfile).toHaveBeenCalledWith('tilly'))
  })

  it('does not replace the startup preference for a registry-source pick', async () => {
    activeGatewayConnectionId.mockReturnValue('mini')

    selectProfile('researcher')

    await vi.waitFor(() => expect(ensureGatewayForAgent).toHaveBeenCalledWith('mini', 'researcher', expect.anything()))
    expect(rememberProfile).not.toHaveBeenCalled()
  })

  it('remembers an already-active local profile after returning from All Profiles', async () => {
    activeGatewayConnectionId.mockReturnValue(null)
    $activeGatewayProfile.set('tilly')

    selectProfile('tilly')

    await vi.waitFor(() => expect(rememberProfile).toHaveBeenCalledWith('tilly'))
  })

  it('keeps local startup persistence when the backend descriptor lookup fails', async () => {
    activeGatewayConnectionId.mockReturnValue(null)

    const getConnection = vi.fn(async () => {
      throw new Error('descriptor unavailable')
    })

    const getConnectionConfig = vi.fn(async () => ({ mode: 'local' }))

    ;(globalThis as { window?: unknown }).window = {
      hermesDesktop: {
        getConnection,
        getConnectionConfig,
        profile: { remember: rememberProfile }
      }
    }

    selectProfile('tilly')

    await vi.waitFor(() => expect(ensureGatewayForProfile).toHaveBeenCalledWith('tilly', expect.anything()))
    await vi.waitFor(() => expect(rememberProfile).toHaveBeenCalledWith('tilly'))
  })

  it('does not replace the local startup preference for a profile SSH override', async () => {
    activeGatewayConnectionId.mockReturnValue(null)

    const getConnection = vi.fn(async () => ({ mode: 'remote', remoteKind: 'ssh' }))

    const getConnectionConfig = vi.fn(async () => ({ mode: 'ssh' }))

    ;(globalThis as { window?: unknown }).window = {
      hermesDesktop: {
        getConnection,
        getConnectionConfig,
        profile: { remember: rememberProfile }
      }
    }

    selectProfile('macmini-hermes')

    await vi.waitFor(() => expect(ensureGatewayForProfile).toHaveBeenCalledWith('macmini-hermes', expect.anything()))
    await vi.waitFor(() => expect(getConnection).toHaveBeenCalledWith('macmini-hermes'))
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(rememberProfile).not.toHaveBeenCalled()
  })
})

// A project tree's "+" on a named This-device profile (#156095).
describe('resolveActiveSourceOwnerRoute', () => {
  it('owns a named This-device project chat on local under a remote primary', () => {
    activeGatewayConnectionId.mockReturnValue('local')
    bareProfileNameStaysLocal.mockReturnValue(false)

    expect(resolveActiveSourceOwnerRoute('builder')).toEqual({ connectionId: 'local', profile: 'builder' })
  })

  it('keeps the legacy profile-only path under a local primary', () => {
    activeGatewayConnectionId.mockReturnValue('local')

    expect(resolveActiveSourceOwnerRoute('builder')).toBeNull()
  })
})

// `/profile <name>` pins the draft, then activates it on the door it pinned.
describe('activatePinnedNewChatProfile', () => {
  it('dials This device for a named local profile under a remote primary', async () => {
    activeGatewayConnectionId.mockReturnValue('local')
    bareProfileNameStaysLocal.mockReturnValue(false)

    await activatePinnedNewChatProfile(pinNewChatProfile('builder'))

    expect(ensureGatewayForAgent).toHaveBeenCalledWith('local', 'builder', expect.anything())
    expect(ensureGatewayForProfile).not.toHaveBeenCalled()
  })

  it('keeps the legacy profile-only door under a local primary', async () => {
    activeGatewayConnectionId.mockReturnValue('local')

    await activatePinnedNewChatProfile(pinNewChatProfile('builder'))

    expect(ensureGatewayForProfile).toHaveBeenCalledWith('builder')
    expect(ensureGatewayForAgent).not.toHaveBeenCalled()
  })
})
