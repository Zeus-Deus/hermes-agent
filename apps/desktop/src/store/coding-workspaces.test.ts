// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { readDesktopDir } from '@/lib/desktop-fs'
import { desktopGit } from '@/lib/desktop-git'
import { activeGatewayConnectionId } from '@/store/gateway'
import { $activeGatewayProfile, $newChatConnectionId, $newChatProfile, $newChatRoute } from '@/store/profile'
import {
  $currentBranch,
  $currentCwd,
  $currentCwdExplicit,
  $newChatWorkspaceTarget,
  setCurrentBranch,
  setCurrentCwdExplicit,
  setCurrentCwdTransient,
  setNewChatWorkspaceTarget
} from '@/store/session'
import { deferred } from '@/test/deferred'

import {
  $codingWorkspaceDraft,
  $codingWorkspacePrefs,
  codingWorkspaceDraftProfile,
  codingWorkspaceOwnsDraft,
  codingWorkspacePrefsFor,
  enableCodingWorkspaceControls,
  failCodingWorkspace,
  prepareCodingWorkspaceForSend,
  releaseCodingWorkspaceSend,
  resetCodingWorkspaceDraft,
  sameWorkspacePath,
  selectCodingWorkspaceIntent,
  setCodingWorkspacePrefs
} from './coding-workspaces'

vi.mock('@/i18n', () => ({ translateNow: (key: string) => key }))

vi.mock('@/lib/desktop-git', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  desktopGit: vi.fn()
}))

vi.mock('@/lib/desktop-fs', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isDesktopFsRemoteMode: vi.fn(() => false),
  readDesktopDir: vi.fn()
}))

vi.mock('@/store/gateway', async importOriginal => {
  const original = await importOriginal<Record<string, unknown>>()

  return { ...original, activeGatewayConnectionId: vi.fn(original.activeGatewayConnectionId as () => null | string) }
})

const PREFS_KEY = 'hermes.desktop.codingWorkspace.v1'
const MAIN = { path: '/repo', branch: 'main', isMain: true, detached: false, locked: false }
const FEATURE = { path: '/repo/.worktrees/feature', branch: 'feature', isMain: false, detached: false, locked: false }

function fakeGit(overrides: Record<string, unknown> = {}) {
  const git = {
    worktreeList: vi.fn(async () => [MAIN, FEATURE]),
    repoStatus: vi.fn(async () => ({ branch: 'main', detached: false, changed: 0 })),
    baseBranchList: vi.fn(async () => [
      { name: 'main', isRemote: false, isDefault: true },
      { name: 'origin/main', isRemote: true, isDefault: false }
    ]),
    worktreeAdd: vi.fn(async (_repo: string, options?: { name?: string }) => ({
      path: `/repo/.worktrees/${options?.name}`,
      branch: `hermes/${options?.name}`,
      repoRoot: '/repo'
    })),
    ...overrides
  }

  vi.mocked(desktopGit).mockReturnValue(git as never)

  return git
}

describe('coding workspace draft', () => {
  beforeEach(() => {
    vi.mocked(readDesktopDir).mockResolvedValue({ entries: [] })
    vi.mocked(activeGatewayConnectionId).mockReturnValue(null)
    resetCodingWorkspaceDraft()
    setNewChatWorkspaceTarget(undefined)
    setCurrentCwdTransient('')
    setCurrentCwdExplicit(false)
    setCurrentBranch('')
  })

  afterEach(() => {
    vi.clearAllMocks()
    $newChatRoute.set(null)
    $newChatProfile.set(null)
    $newChatConnectionId.set(null)
    $activeGatewayProfile.set('default')
    $codingWorkspacePrefs.set({})
    window.localStorage.clear()
  })

  it('records a choice and reads the checkout without creating anything', async () => {
    const git = fakeGit()

    await selectCodingWorkspaceIntent({ path: '/repo', mode: 'worktree' })

    expect($codingWorkspaceDraft.get()).toMatchObject({
      intent: { path: '/repo', mode: 'worktree' },
      status: 'ready',
      inspection: {
        repoRoot: '/repo',
        branch: 'main',
        dirty: false,
        branches: ['main', 'origin/main'],
        worktrees: [MAIN, FEATURE]
      }
    })
    expect(git.worktreeAdd).not.toHaveBeenCalled()
    // Until the worktree exists the draft previews its source checkout, as an explicit workspace.
    expect($newChatWorkspaceTarget.get()).toBe('/repo')
    expect($currentCwd.get()).toBe('/repo')
    expect($currentCwdExplicit.get()).toBe(true)
    expect($currentBranch.get()).toBe('main')
  })

  it('treats a folder git does not know as a plain project folder', async () => {
    fakeGit({ worktreeList: vi.fn(async () => []), repoStatus: vi.fn(async () => null) })

    await selectCodingWorkspaceIntent({ path: '/notes', mode: 'worktree' })

    expect($codingWorkspaceDraft.get()).toMatchObject({
      intent: { path: '/notes', mode: 'folder' },
      inspection: { repoRoot: null, worktrees: [] }
    })
    expect($newChatWorkspaceTarget.get()).toBe('/notes')
    await expect(prepareCodingWorkspaceForSend()).resolves.toEqual({ cwd: '/notes' })
  })

  it('does not guess a plain folder when the two git probes disagree', async () => {
    fakeGit({ worktreeList: vi.fn(async () => []) })

    await expect(selectCodingWorkspaceIntent({ path: '/repo', mode: 'worktree' })).rejects.toThrow(
      'Git did not report a working checkout'
    )
    expect($codingWorkspaceDraft.get().status).toBe('error')
    expect($codingWorkspaceDraft.get().inspection).toBeUndefined()
    // Nothing was read, so Send refuses instead of starting the chat somewhere else.
    await expect(prepareCodingWorkspaceForSend()).rejects.toThrow('Git did not report a working checkout')
  })

  it('previews the chosen existing checkout and its branch', async () => {
    fakeGit()

    await selectCodingWorkspaceIntent({ path: '/repo', mode: 'existing' })
    expect($newChatWorkspaceTarget.get()).toBe('/repo')
    await expect(prepareCodingWorkspaceForSend()).rejects.toThrow('codingWorkspace.selectCheckout')

    await selectCodingWorkspaceIntent({ path: '/repo', mode: 'existing', existingPath: FEATURE.path })
    expect($newChatWorkspaceTarget.get()).toBe(FEATURE.path)
    expect($currentBranch.get()).toBe('feature')
    await expect(prepareCodingWorkspaceForSend()).resolves.toEqual({ cwd: FEATURE.path })
  })

  it('"No project" returns the draft to an ordinary new chat and keeps the one-draft opt-in', async () => {
    fakeGit()
    enableCodingWorkspaceControls()
    await selectCodingWorkspaceIntent({ path: '/repo', mode: 'current' })
    await selectCodingWorkspaceIntent(null)

    expect($codingWorkspaceDraft.get()).toMatchObject({ intent: null, controlsEnabled: true, status: 'idle' })
    expect($newChatWorkspaceTarget.get()).toBeUndefined()
    expect($currentCwdExplicit.get()).toBe(false)
    expect($currentBranch.get()).toBe('')
    await expect(prepareCodingWorkspaceForSend()).resolves.toBeNull()
  })

  it('gives way to a folder picked elsewhere for the same draft', async () => {
    const git = fakeGit()

    enableCodingWorkspaceControls()
    await selectCodingWorkspaceIntent({ path: '/repo', mode: 'worktree' })

    // Re-stating the folder this draft already shows changes nothing.
    setNewChatWorkspaceTarget('/repo')
    expect($codingWorkspaceDraft.get().intent).not.toBeNull()

    // The status bar's folder chooser: the latest pick wins, and no worktree is made for the old one.
    setNewChatWorkspaceTarget('/elsewhere')
    expect($codingWorkspaceDraft.get()).toMatchObject({ intent: null, controlsEnabled: true, status: 'idle' })
    await expect(prepareCodingWorkspaceForSend()).resolves.toBeNull()
    expect(git.worktreeAdd).not.toHaveBeenCalled()
    expect($newChatWorkspaceTarget.get()).toBe('/elsewhere')
  })

  it('ignores an inspection that a newer choice overtook', async () => {
    const slow = deferred<(typeof MAIN)[]>()

    const git = fakeGit({
      worktreeList: vi.fn((path: string) => (path === '/slow' ? slow.promise : Promise.resolve([MAIN])))
    })

    const first = selectCodingWorkspaceIntent({ path: '/slow', mode: 'current' })
    await selectCodingWorkspaceIntent({ path: '/repo', mode: 'current' })
    slow.resolve([{ ...MAIN, path: '/slow' }])
    await first

    expect(git.worktreeList).toHaveBeenCalledTimes(2)
    expect($codingWorkspaceDraft.get().intent?.path).toBe('/repo')
    expect($newChatWorkspaceTarget.get()).toBe('/repo')
  })

  it('creates the new worktree at Send, once, from the chosen base', async () => {
    const git = fakeGit()

    await selectCodingWorkspaceIntent({ path: '/repo', mode: 'worktree', base: 'origin/main' })

    const prepared = await prepareCodingWorkspaceForSend()

    expect(git.worktreeAdd).toHaveBeenCalledExactlyOnceWith('/repo', {
      base: 'origin/main',
      name: expect.stringMatching(/^task-[0-9a-f]{12}$/)
    })

    const cwd = (prepared as { cwd: string }).cwd

    expect(cwd).toMatch(/^\/repo\/\.worktrees\/task-[0-9a-f]{12}$/)
    expect(readDesktopDir).toHaveBeenCalledWith(cwd)
    expect($newChatWorkspaceTarget.get()).toBe(cwd)
    expect($currentCwd.get()).toBe(cwd)
    expect($currentCwdExplicit.get()).toBe(true)
    // Locked until the caller reports how the create ended.
    expect($codingWorkspaceDraft.get()).toMatchObject({ status: 'preparing', preparedPath: cwd })
    await expect(selectCodingWorkspaceIntent(null)).rejects.toThrow('already prepared')

    // The create failed: the retry runs in the same checkout, not a second one.
    failCodingWorkspace(new Error('create failed'))
    expect($codingWorkspaceDraft.get()).toMatchObject({ status: 'error', error: 'create failed', preparedPath: cwd })
    await expect(prepareCodingWorkspaceForSend()).resolves.toEqual({ cwd })
    expect(git.worktreeAdd).toHaveBeenCalledTimes(1)

    releaseCodingWorkspaceSend()
    expect($codingWorkspaceDraft.get().status).toBe('ready')
  })

  it('bases a new worktree on the branch the project stands on when none was chosen', async () => {
    const git = fakeGit({ repoStatus: vi.fn(async () => ({ branch: 'develop', detached: false, changed: 2 })) })

    await selectCodingWorkspaceIntent({ path: '/repo', mode: 'worktree' })
    expect($codingWorkspaceDraft.get().inspection).toMatchObject({ branch: 'develop', dirty: true })
    await prepareCodingWorkspaceForSend()

    expect(git.worktreeAdd).toHaveBeenCalledWith('/repo', expect.objectContaining({ base: 'develop' }))
  })

  it('uses the main checkout for "Current checkout" even when the project folder is a linked worktree', async () => {
    const git = fakeGit()

    await selectCodingWorkspaceIntent({ path: FEATURE.path, mode: 'current' })

    await expect(prepareCodingWorkspaceForSend()).resolves.toEqual({ cwd: '/repo' })
    expect(git.worktreeAdd).not.toHaveBeenCalled()
  })

  it('refuses a directory that is not there instead of letting the chat start elsewhere', async () => {
    fakeGit()
    await selectCodingWorkspaceIntent({ path: '/repo', mode: 'existing', existingPath: FEATURE.path })
    vi.mocked(readDesktopDir).mockResolvedValue({ entries: [], error: 'ENOENT' })

    await expect(prepareCodingWorkspaceForSend()).rejects.toThrow(`Workspace folder is not available: ${FEATURE.path}`)
    expect($codingWorkspaceDraft.get()).toMatchObject({ status: 'error' })
  })

  it('keeps a failed worktree creation on the draft and creates nothing twice on retry', async () => {
    const git = fakeGit({ worktreeAdd: vi.fn().mockRejectedValueOnce(new Error('fatal: invalid reference')) })

    await selectCodingWorkspaceIntent({ path: '/repo', mode: 'worktree' })
    await expect(prepareCodingWorkspaceForSend()).rejects.toThrow('fatal: invalid reference')
    expect($codingWorkspaceDraft.get()).toMatchObject({ status: 'error', error: 'fatal: invalid reference' })
    expect($codingWorkspaceDraft.get().preparedPath).toBeUndefined()
    // The draft still points at the source checkout it previewed.
    expect($newChatWorkspaceTarget.get()).toBe('/repo')

    git.worktreeAdd.mockResolvedValueOnce({
      path: '/repo/.worktrees/task-a',
      branch: 'hermes/task-a',
      repoRoot: '/repo'
    })
    await expect(prepareCodingWorkspaceForSend()).resolves.toEqual({ cwd: '/repo/.worktrees/task-a' })
  })

  it('stops, without touching the new draft, when the draft was replaced while its worktree was made', async () => {
    const adding = deferred<{ path: string; branch: string; repoRoot: string }>()

    fakeGit({ worktreeAdd: vi.fn(() => adding.promise) })
    await selectCodingWorkspaceIntent({ path: '/repo', mode: 'worktree' })

    const pending = prepareCodingWorkspaceForSend()

    resetCodingWorkspaceDraft()
    setNewChatWorkspaceTarget(undefined)
    adding.resolve({ path: '/repo/.worktrees/task-a', branch: 'hermes/task-a', repoRoot: '/repo' })

    await expect(pending).resolves.toBe('superseded')
    expect($codingWorkspaceDraft.get()).toMatchObject({ intent: null, status: 'idle' })
    expect($newChatWorkspaceTarget.get()).toBeUndefined()
  })

  it('waits for a choice that is still being read before sending', async () => {
    const listing = deferred<(typeof MAIN)[]>()

    fakeGit({ worktreeList: vi.fn(() => listing.promise) })

    const selecting = selectCodingWorkspaceIntent({ path: '/repo', mode: 'current' })
    const preparing = prepareCodingWorkspaceForSend()

    listing.resolve([MAIN])
    await selecting

    await expect(preparing).resolves.toEqual({ cwd: '/repo' })
  })
})

describe('coding workspace preferences', () => {
  afterEach(() => {
    $codingWorkspacePrefs.set({})
    window.localStorage.clear()
  })

  it('defaults to hidden controls and a new worktree, per profile, and stores only what differs', () => {
    expect(codingWorkspacePrefsFor('coder')).toEqual({ showControls: false, defaultCheckout: 'worktree' })

    setCodingWorkspacePrefs('coder', { showControls: true })
    expect(codingWorkspacePrefsFor('coder')).toEqual({ showControls: true, defaultCheckout: 'worktree' })
    expect(codingWorkspacePrefsFor('default').showControls).toBe(false)
    expect(JSON.parse(window.localStorage.getItem(PREFS_KEY)!)).toEqual({ coder: { showControls: true } })

    setCodingWorkspacePrefs('coder', { defaultCheckout: 'current' })
    setCodingWorkspacePrefs('coder', { showControls: false })
    expect(JSON.parse(window.localStorage.getItem(PREFS_KEY)!)).toEqual({ coder: { defaultCheckout: 'current' } })

    setCodingWorkspacePrefs('coder', { defaultCheckout: 'worktree' })
    expect($codingWorkspacePrefs.get()).toEqual({})
  })

  it('names the root profile "default"', () => {
    setCodingWorkspacePrefs(null, { showControls: true })

    expect(codingWorkspacePrefsFor('default').showControls).toBe(true)
    expect(codingWorkspacePrefsFor(undefined).showControls).toBe(true)
  })
})

describe('coding workspace draft owner', () => {
  afterEach(() => {
    vi.mocked(activeGatewayConnectionId).mockReturnValue(null)
    $newChatRoute.set(null)
    $newChatProfile.set(null)
    $activeGatewayProfile.set('default')
  })

  it('offers the pickers only to a draft created on the gateway this window looks at', () => {
    vi.mocked(activeGatewayConnectionId).mockReturnValue('local')
    $activeGatewayProfile.set('coder')

    expect(codingWorkspaceOwnsDraft()).toBe(true)
    expect(codingWorkspaceDraftProfile()).toBe('coder')

    $newChatRoute.set({ connectionId: 'studio', profile: 'reviewer' } as never)
    expect(codingWorkspaceOwnsDraft()).toBe(false)
    expect(codingWorkspaceDraftProfile()).toBe('reviewer')

    $newChatRoute.set({ connectionId: 'local', profile: 'reviewer' } as never)
    expect(codingWorkspaceOwnsDraft()).toBe(true)
  })

  it('compares backend paths on trailing separators only', () => {
    expect(sameWorkspacePath('/repo/.worktrees/a/', '/repo/.worktrees/a')).toBe(true)
    expect(sameWorkspacePath('/repo', '/repo/.worktrees/a')).toBe(false)
    expect(sameWorkspacePath(undefined, '/repo')).toBe(false)
    expect(sameWorkspacePath('', '')).toBe(false)
  })
})
