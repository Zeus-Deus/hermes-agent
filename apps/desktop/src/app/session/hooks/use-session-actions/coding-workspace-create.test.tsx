import { act, cleanup, render, waitFor } from '@testing-library/react'
import type { MutableRefObject } from 'react'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { readDesktopDir } from '@/lib/desktop-fs'
import { desktopGit } from '@/lib/desktop-git'
import {
  $codingWorkspaceDraft,
  resetCodingWorkspaceDraft,
  selectCodingWorkspaceIntent
} from '@/store/coding-workspaces'
import { $activeGatewayProfile, $newChatProfile, $newChatRoute } from '@/store/profile'
import {
  $currentCwd,
  $newChatWorkspaceTarget,
  setCurrentCwdExplicit,
  setCurrentCwdTransient,
  setNewChatWorkspaceTarget,
  setSessions
} from '@/store/session'
import { deferred } from '@/test/deferred'

import type { ClientSessionState } from '../../../types'

import { useSessionActions } from './index'

// The composer's project/checkout choice at the first Send: the checkout is
// prepared with the window's git, and the session is created in it through the
// ordinary `cwd` of session.create. No other request is made for it.

vi.mock('@/hermes', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listAllProfileSessions: vi.fn(),
  setApiRequestProfile: vi.fn()
}))

vi.mock('@/store/profile', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureGatewayAgent: vi.fn().mockResolvedValue(undefined),
  ensureGatewayProfile: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@/components/pane-shell/tree/store', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  noteActiveTreeGroup: vi.fn(),
  revealTreePane: vi.fn()
}))

vi.mock('@/lib/desktop-git', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  desktopGit: vi.fn()
}))

vi.mock('@/lib/desktop-fs', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isDesktopFsRemoteMode: vi.fn(() => false),
  readDesktopDir: vi.fn()
}))

type Handle = Pick<ReturnType<typeof useSessionActions>, 'createBackendSessionForSend' | 'startFreshSessionDraft'>
type Gateway = <T>(method: string, params?: Record<string, unknown>) => Promise<T>

function Harness({
  getRouteToken,
  onReady,
  requestGateway
}: {
  getRouteToken?: () => string
  onReady: (handle: Handle) => void
  requestGateway: Gateway
}) {
  const ref = <T,>(value: T): MutableRefObject<T> => ({ current: value })

  const actions = useSessionActions({
    activeSessionId: null,
    activeSessionIdRef: ref<null | string>(null),
    busyRef: ref(false),
    creatingSessionRef: ref(false),
    ensureSessionState: () => ({}) as ClientSessionState,
    getRouteToken: getRouteToken ?? (() => 'token'),
    getRoutedStoredSessionId: () => null,
    navigate: vi.fn() as never,
    requestGateway,
    resetViewSync: vi.fn(),
    routedSessionId: null,
    runtimeIdByStoredSessionIdRef: ref(new Map<string, string>()),
    selectedStoredSessionId: null,
    selectedStoredSessionIdRef: ref<null | string>(null),
    sessionStateByRuntimeIdRef: ref(new Map<string, ClientSessionState>()),
    syncSessionStateToView: vi.fn(),
    updateSessionState: () => ({}) as ClientSessionState
  })

  useEffect(() => {
    onReady(actions)
  }, [actions, onReady])

  return null
}

const MAIN = { path: '/repo', branch: 'main', isMain: true, detached: false, locked: false }
const WORKTREE = '/repo/.worktrees/task-0123456789ab'

// Everything desktopSessionCreateParams can send for a new chat (session-create-request.ts).
const CREATE_FIELDS = [
  'cols',
  'cwd',
  'cwd_explicit',
  'fast',
  'model',
  'profile',
  'provider',
  'reasoning_effort',
  'request_id',
  'service_tier',
  'source'
]

function fakeGit() {
  const git = {
    worktreeList: vi.fn(async () => [MAIN]),
    repoStatus: vi.fn(async () => ({ branch: 'main', detached: false, changed: 0 })),
    baseBranchList: vi.fn(async () => [{ name: 'main', isRemote: false, isDefault: true }]),
    worktreeAdd: vi.fn(async () => ({ path: WORKTREE, branch: 'hermes/task-0123456789ab', repoRoot: '/repo' }))
  }

  vi.mocked(desktopGit).mockReturnValue(git as never)

  return git
}

/** A backend that starts the session in `cwd` (default: where it was asked to). */
function backend(cwd?: (requested: unknown) => string | undefined) {
  const creates: Record<string, unknown>[] = []
  const calls: string[] = []

  const requestGateway = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    calls.push(method)

    if (method === 'session.create') {
      creates.push(params ?? {})

      return {
        session_id: `rt-${creates.length}`,
        stored_session_id: null,
        info: { cwd: cwd ? cwd(params?.cwd) : params?.cwd }
      } as never
    }

    return {} as never
  })

  return { calls, creates, requestGateway: requestGateway as unknown as Gateway }
}

async function mount(requestGateway: Gateway, getRouteToken?: () => string): Promise<Handle> {
  let handle: Handle | null = null

  render(<Harness getRouteToken={getRouteToken} onReady={value => (handle = value)} requestGateway={requestGateway} />)
  await waitFor(() => expect(handle).not.toBeNull())

  return handle!
}

describe('new chat in a chosen project and checkout', () => {
  beforeEach(() => {
    vi.mocked(readDesktopDir).mockResolvedValue({ entries: [] })
    resetCodingWorkspaceDraft()
    setNewChatWorkspaceTarget(undefined)
    setCurrentCwdTransient('')
    setCurrentCwdExplicit(false)
    $newChatRoute.set(null)
    $newChatProfile.set(null)
    $activeGatewayProfile.set('default')
  })

  afterEach(() => {
    cleanup()
    setSessions([])
    vi.clearAllMocks()
  })

  it('creates the worktree at Send and starts the session in it through the ordinary cwd', async () => {
    const git = fakeGit()
    const { calls, creates, requestGateway } = backend()
    const handle = await mount(requestGateway)

    await act(() => selectCodingWorkspaceIntent({ path: '/repo', mode: 'worktree' }))
    expect(git.worktreeAdd).not.toHaveBeenCalled()
    expect(calls).toEqual([])

    let runtimeId: null | string = null

    await act(async () => {
      runtimeId = await handle.createBackendSessionForSend('first message')
    })

    expect(runtimeId).toBe('rt-1')
    expect(git.worktreeAdd).toHaveBeenCalledTimes(1)
    expect(creates).toHaveLength(1)
    expect(creates[0]).toMatchObject({ cwd: WORKTREE, cwd_explicit: true, source: 'desktop' })
    // Only fields session.create already takes: the choice travels as the ordinary cwd.
    expect(Object.keys(creates[0]).filter(field => !CREATE_FIELDS.includes(field))).toEqual([])
    expect(calls.filter(method => method !== 'session.create')).toEqual([])
    // The choice is the chat's directory now; the next draft starts without one.
    expect($codingWorkspaceDraft.get()).toMatchObject({ intent: null, status: 'idle' })
    expect($currentCwd.get()).toBe(WORKTREE)
  })

  it('starts in the main checkout without creating anything for "Current checkout"', async () => {
    const git = fakeGit()
    const { creates, requestGateway } = backend()
    const handle = await mount(requestGateway)

    await act(() => selectCodingWorkspaceIntent({ path: '/repo', mode: 'current' }))
    await act(async () => {
      await handle.createBackendSessionForSend()
    })

    expect(git.worktreeAdd).not.toHaveBeenCalled()
    expect(creates[0]).toMatchObject({ cwd: '/repo', cwd_explicit: true })
  })

  it('refuses a session the backend placed elsewhere, keeps the draft, and reuses the worktree on retry', async () => {
    const git = fakeGit()
    let misplace = true
    const { calls, creates, requestGateway } = backend(requested => (misplace ? '/srv/other' : String(requested)))
    const handle = await mount(requestGateway)

    await act(() => selectCodingWorkspaceIntent({ path: '/repo', mode: 'worktree' }))

    await act(async () => {
      await expect(handle.createBackendSessionForSend()).rejects.toThrow(
        `The backend did not start this chat in the selected workspace (/srv/other instead of ${WORKTREE})`
      )
    })

    // The misplaced session is closed, never left to run in the wrong folder.
    expect(calls).toEqual(['session.create', 'session.close'])
    expect($codingWorkspaceDraft.get()).toMatchObject({
      intent: { path: '/repo', mode: 'worktree' },
      preparedPath: WORKTREE,
      status: 'error'
    })
    expect($codingWorkspaceDraft.get().error).toContain('did not start this chat in the selected workspace')

    misplace = false

    await act(async () => {
      await expect(handle.createBackendSessionForSend()).resolves.toBe('rt-2')
    })

    expect(git.worktreeAdd).toHaveBeenCalledTimes(1)
    expect(creates[1]).toMatchObject({ cwd: WORKTREE, cwd_explicit: true })
    expect($codingWorkspaceDraft.get().intent).toBeNull()
  })

  it('does not create a session when the worktree cannot be made', async () => {
    const git = fakeGit()

    git.worktreeAdd.mockRejectedValueOnce(new Error('fatal: not a valid object name'))

    const { calls, requestGateway } = backend()
    const handle = await mount(requestGateway)

    await act(() => selectCodingWorkspaceIntent({ path: '/repo', mode: 'worktree' }))
    await act(async () => {
      await expect(handle.createBackendSessionForSend()).rejects.toThrow('fatal: not a valid object name')
    })

    expect(calls).toEqual([])
    expect($codingWorkspaceDraft.get()).toMatchObject({ status: 'error', error: 'fatal: not a valid object name' })
    expect($newChatWorkspaceTarget.get()).toBe('/repo')
  })

  it('stops quietly, and unlocks the choice, when the user left the draft while the worktree was made', async () => {
    const git = fakeGit()
    const adding = deferred<{ path: string; branch: string; repoRoot: string }>()

    git.worktreeAdd.mockReturnValueOnce(adding.promise)

    let token = 'draft'
    const { calls, requestGateway } = backend()
    const handle = await mount(requestGateway, () => token)

    await act(() => selectCodingWorkspaceIntent({ path: '/repo', mode: 'worktree' }))

    let result: null | string = 'unset'

    await act(async () => {
      const pending = handle.createBackendSessionForSend()

      token = 'another-chat'
      adding.resolve({ path: WORKTREE, branch: 'hermes/task-0123456789ab', repoRoot: '/repo' })
      result = await pending
    })

    expect(result).toBeNull()
    expect(calls).toEqual([])
    // The checkout stays with the draft for when the user returns to it.
    expect($codingWorkspaceDraft.get()).toMatchObject({ preparedPath: WORKTREE, status: 'ready' })
  })

  it('leaves a draft without a choice exactly as it was', async () => {
    const git = fakeGit()
    const { calls, creates, requestGateway } = backend()
    const handle = await mount(requestGateway)

    setCurrentCwdTransient('/somewhere')

    await act(async () => {
      await handle.createBackendSessionForSend()
    })

    expect(calls).toEqual(['session.create'])
    expect(creates[0]).toMatchObject({ cwd: '/somewhere', cwd_explicit: false })
    expect(git.worktreeList).not.toHaveBeenCalled()
    expect(readDesktopDir).not.toHaveBeenCalled()
  })

  it('starts every new draft without a choice', async () => {
    fakeGit()

    const { requestGateway } = backend()
    const handle = await mount(requestGateway)

    await act(() => selectCodingWorkspaceIntent({ path: '/repo', mode: 'current' }))
    expect($codingWorkspaceDraft.get().intent).not.toBeNull()

    act(() => handle.startFreshSessionDraft({ preserveRoute: true }))

    expect($codingWorkspaceDraft.get()).toMatchObject({ intent: null, status: 'idle' })
  })
})
