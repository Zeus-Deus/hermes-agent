import { randomUuid } from '@hermes/shared'
import { atom } from 'nanostores'

import type { HermesGitWorktree } from '@/global'
import { translateNow } from '@/i18n'
import { readDesktopDir } from '@/lib/desktop-fs'
import { desktopGit } from '@/lib/desktop-git'
import { Codecs, persistentAtom } from '@/lib/persisted'
import { activeGatewayConnectionId } from '@/store/gateway'
import { $activeGatewayProfile, $newChatProfile, normalizeProfileKey, resolveNewChatOwnerRoute } from '@/store/profile'
import { resolveNewSessionCwd, startWorkInRepo } from '@/store/projects'
import {
  $newChatWorkspaceTarget,
  setCurrentBranch,
  setCurrentCwd,
  setCurrentCwdExplicit,
  setCurrentCwdTransient,
  setNewChatWorkspaceTarget
} from '@/store/session'

// The project/checkout choice of the new-chat draft in the main composer.
//
// Desktop-only on purpose. The choice becomes the draft's ordinary workspace
// target ($newChatWorkspaceTarget), so `session.create` carries it as `cwd` like
// any other explicitly chosen folder and the backend stores it as the session's
// working directory. A "New worktree" choice is made with the same git facade
// the New worktree dialog uses, but only at the first Send. Nothing here adds
// a backend call or server-side state.

export type CodingWorkspaceMode = 'worktree' | 'existing' | 'current' | 'folder'

export interface CodingWorkspaceIntent {
  path: string
  mode: CodingWorkspaceMode
  existingPath?: string
  base?: string
}

export interface CodingWorkspaceInspection {
  path: string
  /** Main checkout of the repository; null for a folder that is not a Git checkout. */
  repoRoot: null | string
  /** Branch checked out at `path`; null when detached or not a repository. */
  branch: null | string
  dirty: boolean
  branches: string[]
  worktrees: HermesGitWorktree[]
}

export interface CodingWorkspaceDraft {
  intent: CodingWorkspaceIntent | null
  /** One-draft opt-in ("Work in project…") for a profile whose controls are off. */
  controlsEnabled?: boolean
  status: 'idle' | 'inspecting' | 'ready' | 'preparing' | 'error'
  inspection?: CodingWorkspaceInspection
  /** The worktree made for this draft at Send. A retried Send reuses it. */
  preparedPath?: string
  error?: string
  /** Changes whenever the draft or its intent is replaced; async work compares it. */
  revision: number
}

export const $codingWorkspaceDraft = atom<CodingWorkspaceDraft>({ intent: null, status: 'idle', revision: 0 })

let inspectionInFlight: null | Promise<unknown> = null
// The workspace target this store last gave the draft. Any other value was picked elsewhere.
let ownTarget: string | undefined

const nextRevision = () => $codingWorkspaceDraft.get().revision + 1
const isCurrent = (revision: number) => $codingWorkspaceDraft.get().revision === revision
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** A new draft starts with no workspace choice (and no one-draft opt-in). */
export function resetCodingWorkspaceDraft(): void {
  $codingWorkspaceDraft.set({ intent: null, status: 'idle', revision: nextRevision() })
}

export function enableCodingWorkspaceControls(): void {
  $codingWorkspaceDraft.set({ ...$codingWorkspaceDraft.get(), controlsEnabled: true })
}

export function failCodingWorkspace(error: unknown): void {
  const draft = $codingWorkspaceDraft.get()

  if (draft.intent) {
    $codingWorkspaceDraft.set({ ...draft, status: 'error', error: errorText(error) })
  }
}

// ── Preferences ──────────────────────────────────────────────────────────────
// Kept in this Desktop's localStorage, per profile name. The key is not one of
// the shared UI preferences (lib/ui-preferences/keys.ts), so it never leaves
// this browser profile and no backend file holds it.

export interface CodingWorkspacePrefs {
  showControls: boolean
  defaultCheckout: 'current' | 'worktree'
}

type StoredPrefs = Record<string, Partial<CodingWorkspacePrefs>>

function sanitizePrefs(value: unknown): StoredPrefs {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }

  const prefs: StoredPrefs = {}

  for (const [profile, raw] of Object.entries(value)) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const entry = raw as Record<string, unknown>

      prefs[profile] = {
        ...(entry.showControls === true ? { showControls: true } : {}),
        ...(entry.defaultCheckout === 'current' ? { defaultCheckout: 'current' as const } : {})
      }
    }
  }

  return prefs
}

export const $codingWorkspacePrefs = persistentAtom<StoredPrefs>(
  'hermes.desktop.codingWorkspace.v1',
  {},
  Codecs.json(sanitizePrefs)
)

export function codingWorkspacePrefsFor(
  profile: null | string | undefined,
  prefs: StoredPrefs = $codingWorkspacePrefs.get()
): CodingWorkspacePrefs {
  const stored = prefs[normalizeProfileKey(profile)]

  return { showControls: stored?.showControls === true, defaultCheckout: stored?.defaultCheckout ?? 'worktree' }
}

export function setCodingWorkspacePrefs(
  profile: null | string | undefined,
  patch: Partial<CodingWorkspacePrefs>
): void {
  const key = normalizeProfileKey(profile)
  const next = { ...codingWorkspacePrefsFor(key), ...patch }
  const { [key]: _previous, ...others } = $codingWorkspacePrefs.get()

  // Defaults are not stored, so an untouched profile leaves no trace.
  $codingWorkspacePrefs.set(
    next.showControls || next.defaultCheckout === 'current'
      ? {
          ...others,
          [key]: {
            ...(next.showControls ? { showControls: true } : {}),
            ...(next.defaultCheckout === 'current' ? { defaultCheckout: 'current' as const } : {})
          }
        }
      : others
  )
}

// ── Draft owner ──────────────────────────────────────────────────────────────

/** The profile the next new chat is created in. */
export function codingWorkspaceDraftProfile(): string {
  return normalizeProfileKey(
    resolveNewChatOwnerRoute()?.profile || $newChatProfile.get() || $activeGatewayProfile.get()
  )
}

/**
 * Projects and git here are the window's: the project tree of the active
 * gateway, and its filesystem. A draft routed to another gateway would create
 * its session on a machine this picker did not look at, so it gets no picker.
 */
export function codingWorkspaceOwnsDraft(): boolean {
  const route = resolveNewChatOwnerRoute()
  const active = activeGatewayConnectionId()

  return !route || !active || route.connectionId === active
}

// ── Selection ────────────────────────────────────────────────────────────────

const stripSeparators = (path: string) => (path.length > 1 ? path.replace(/[\\/]+$/, '') : path)

/** The backend echoes the directory it gave the session; compare it loosely on trailing separators only. */
export function sameWorkspacePath(left: null | string | undefined, right: null | string | undefined): boolean {
  return Boolean(left && right) && stripSeparators(left!.trim()) === stripSeparators(right!.trim())
}

async function inspectWorkspace(path: string): Promise<CodingWorkspaceInspection> {
  const git = desktopGit()

  if (!git) {
    throw new Error('Git is unavailable in this window')
  }

  const [worktrees, status] = await Promise.all([git.worktreeList(path), git.repoStatus(path)])

  if (worktrees.length === 0) {
    if (status) {
      // The two probes disagree: do not guess a plain folder for a repository.
      throw new Error('Git did not report a working checkout')
    }

    return { path, repoRoot: null, branch: null, dirty: false, branches: [], worktrees: [] }
  }

  const root = (worktrees.find(tree => tree.isMain) ?? worktrees[0]).path
  const bases = await git.baseBranchList(root).catch(() => [])

  return {
    path,
    repoRoot: root,
    branch: status && !status.detached ? status.branch : null,
    dirty: Boolean(status && status.changed > 0),
    branches: bases.map(branch => branch.name),
    worktrees
  }
}

/** Where the draft would run right now. A new worktree does not exist yet: its source checkout stands in. */
function draftDirectory(intent: CodingWorkspaceIntent, inspection: CodingWorkspaceInspection): string {
  if (!inspection.repoRoot) {
    return intent.path
  }

  return intent.mode === 'existing' && intent.existingPath ? intent.existingPath : inspection.repoRoot
}

function showDraftDirectory(intent: CodingWorkspaceIntent, inspection: CodingWorkspaceInspection): void {
  const directory = draftDirectory(intent, inspection)
  const tree = inspection.worktrees.find(candidate => sameWorkspacePath(candidate.path, directory))

  // Transient: a selection is intent. The directory is remembered as the
  // user's workspace only once a chat is really started in it (first Send).
  ownTarget = directory
  setCurrentCwdTransient(directory)
  setCurrentCwdExplicit(true)
  setNewChatWorkspaceTarget(directory)
  setCurrentBranch(tree?.branch || '')
}

/** A selection records intent and reads facts. It never creates a checkout. */
export async function selectCodingWorkspaceIntent(intent: CodingWorkspaceIntent | null): Promise<void> {
  const previous = $codingWorkspaceDraft.get()

  if (previous.status === 'preparing' || previous.preparedPath) {
    throw new Error('This workspace is already prepared. Start a new chat to change it.')
  }

  const revision = nextRevision()

  if (!intent) {
    $codingWorkspaceDraft.set({ intent: null, controlsEnabled: previous.controlsEnabled, status: 'idle', revision })
    // Back to what a plain new chat resolves (see startFreshSessionDraft).
    setNewChatWorkspaceTarget(undefined)
    setCurrentCwdExplicit(false)
    setCurrentCwdTransient(resolveNewSessionCwd())
    setCurrentBranch('')

    return
  }

  $codingWorkspaceDraft.set({
    intent: { ...intent },
    controlsEnabled: previous.controlsEnabled,
    status: 'inspecting',
    // Same folder (a mode or base change): keep the facts on screen while they refresh.
    inspection: previous.intent?.path === intent.path ? previous.inspection : undefined,
    revision
  })

  const run = inspectWorkspace(intent.path)

  inspectionInFlight = run

  try {
    const inspection = await run

    if (!isCurrent(revision)) {
      return
    }

    const settled: CodingWorkspaceIntent = inspection.repoRoot
      ? intent.mode === 'folder'
        ? { path: intent.path, mode: 'current' }
        : intent
      : { path: intent.path, mode: 'folder' }

    $codingWorkspaceDraft.set({ ...$codingWorkspaceDraft.get(), intent: settled, status: 'ready', inspection })
    showDraftDirectory(settled, inspection)
  } catch (error) {
    if (isCurrent(revision)) {
      $codingWorkspaceDraft.set({ ...$codingWorkspaceDraft.get(), status: 'error', error: errorText(error) })
    }

    throw error
  } finally {
    if (inspectionInFlight === run) {
      inspectionInFlight = null
    }
  }
}

// The draft's folder can also be picked outside this store (the status bar's
// folder chooser). The latest pick wins: the choice made here is dropped, so
// the row never names a project the chat will not start in.
$newChatWorkspaceTarget.listen(target => {
  const draft = $codingWorkspaceDraft.get()

  if (draft.intent && draft.status !== 'preparing' && typeof target === 'string' && target !== ownTarget) {
    $codingWorkspaceDraft.set({
      intent: null,
      controlsEnabled: draft.controlsEnabled,
      status: 'idle',
      revision: nextRevision()
    })
  }
})

// ── First Send ───────────────────────────────────────────────────────────────

export interface PreparedCodingWorkspace {
  /** The directory the session must be created in. */
  cwd: string
}

/**
 * Settle the draft's workspace at the first Send: create the new worktree when
 * that was chosen (once: a retried Send reuses it), check the directory is
 * there, then make it the draft's explicit workspace target. Null when the
 * draft has no choice. `'superseded'` when the draft was replaced meanwhile:
 * the caller stops.
 */
export async function prepareCodingWorkspaceForSend(): Promise<'superseded' | null | PreparedCodingWorkspace> {
  if (!$codingWorkspaceDraft.get().intent) {
    return null
  }

  const revision = $codingWorkspaceDraft.get().revision

  await inspectionInFlight?.catch(() => undefined)

  if (!isCurrent(revision)) {
    return 'superseded'
  }

  const draft = $codingWorkspaceDraft.get()
  const { inspection, intent } = draft

  if (!intent || !inspection) {
    // The checkout was never read: refuse rather than start somewhere else.
    throw new Error(draft.error || 'The selected workspace could not be inspected')
  }

  if (inspection.repoRoot && intent.mode === 'existing' && !intent.existingPath) {
    throw new Error(translateNow('codingWorkspace.selectCheckout'))
  }

  let cwd = draft.preparedPath ?? draftDirectory(intent, inspection)

  $codingWorkspaceDraft.set({ ...draft, status: 'preparing', error: undefined })

  try {
    if (inspection.repoRoot && intent.mode === 'worktree' && !draft.preparedPath) {
      const base = intent.base ?? inspection.branch ?? undefined

      const created = await startWorkInRepo(inspection.repoRoot, {
        name: `task-${randomUuid().replace(/-/g, '').slice(0, 12)}`,
        ...(base ? { base } : {})
      })

      if (!created?.path) {
        throw new Error('Git is unavailable in this window')
      }

      cwd = created.path

      if (isCurrent(revision)) {
        // Recorded before anything else can fail, so a retried Send reuses this checkout.
        $codingWorkspaceDraft.set({ ...$codingWorkspaceDraft.get(), preparedPath: cwd })
      }
    }

    // The backend accepts an explicitly chosen directory it cannot find, and the
    // chat would then run in the nearest folder that does exist. Refuse here instead.
    const listing = await readDesktopDir(cwd)

    if (listing.error) {
      throw new Error(`Workspace folder is not available: ${cwd}`)
    }
  } catch (error) {
    if (isCurrent(revision)) {
      $codingWorkspaceDraft.set({ ...$codingWorkspaceDraft.get(), status: 'error', error: errorText(error) })
    }

    throw error
  }

  if (!isCurrent(revision)) {
    return 'superseded'
  }

  // Still `preparing`: the choice stays locked until the caller reports how the
  // create ended (reset on success, fail/release otherwise).
  ownTarget = cwd
  setCurrentCwd(cwd)
  setCurrentCwdExplicit(true)
  setNewChatWorkspaceTarget(cwd)

  return { cwd }
}

/** The create stopped without a session and without an error (the user moved on): unlock the choice. */
export function releaseCodingWorkspaceSend(): void {
  const draft = $codingWorkspaceDraft.get()

  if (draft.status === 'preparing') {
    $codingWorkspaceDraft.set({ ...draft, status: 'ready' })
  }
}
