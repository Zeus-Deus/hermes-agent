import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { SidebarProjectTree } from '@/app/chat/sidebar/projects/workspace-groups'
import { StatusRow } from '@/components/chat/status-row'
import type { CodingWorkspaceDraft, CodingWorkspaceInspection } from '@/store/coding-workspaces'
import { $projectTree } from '@/store/project-tree'

import { PROJECT_MENU_LIMIT } from './coding-project-picker'
import { CodingWorkspaceControls, workspaceRowClassName } from './coding-workspace-controls'

const mocks = vi.hoisted(() => ({ refreshTree: vi.fn(async () => undefined), select: vi.fn(async () => undefined) }))

vi.mock('@/store/coding-workspaces', () => ({ selectCodingWorkspaceIntent: mocks.select }))

vi.mock('@/store/projects', async () => {
  const { $projectTree: tree } = await import('@/store/project-tree')

  return {
    $projectTree: tree,
    projectRootCwd: (node: { path?: null | string }) => (node.path || '').trim(),
    refreshProjectTree: mocks.refreshTree
  }
})

vi.mock('@/i18n', async () => {
  const { en } = await import('@/i18n/en')

  return { useI18n: () => ({ t: en }) }
})

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.releasePointerCapture = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  $projectTree.set([])
})

const tree = (path: string, branch: null | string, isMain = false) => ({
  path,
  branch,
  isMain,
  detached: branch === null,
  locked: false
})

const repo = (overrides: Partial<CodingWorkspaceInspection> = {}): CodingWorkspaceInspection => ({
  path: '/repo',
  repoRoot: '/repo',
  branch: 'main',
  dirty: false,
  branches: ['main', 'release'],
  worktrees: [tree('/repo', 'main', true), tree('/repo/.worktrees/task', 'task/real')],
  ...overrides
})

const draftOf = (overrides: Partial<CodingWorkspaceDraft> = {}): CodingWorkspaceDraft => ({
  intent: { path: '/repo', mode: 'worktree' },
  inspection: repo(),
  status: 'ready',
  revision: 1,
  ...overrides
})

const project = (id: string, path: string): SidebarProjectTree =>
  ({ id, label: `Project ${id}`, path, repos: [] }) as never

function mount(draft: CodingWorkspaceDraft, props: { onSelectFolder?: () => void; targetPath?: string } = {}) {
  return render(
    <CodingWorkspaceControls
      defaultCheckout="worktree"
      draft={draft}
      onSelectFolder={props.onSelectFolder ?? vi.fn()}
      targetPath={props.targetPath}
    />
  )
}

describe('coding workspace controls', () => {
  it('keeps the coding row chrome and one leading slot while reading and preparing', () => {
    const reference = render(
      <StatusRow className={workspaceRowClassName} leading={<span />}>
        Coding row
      </StatusRow>
    )

    const chrome = reference.container.firstElementChild!
    const view = mount(draftOf())
    const row = () => view.container.querySelector('.coding-status-bar')!

    expect(row().className).toBe(chrome.className)
    expect(row().firstElementChild!.querySelector('.codicon-git-branch')).toBeTruthy()

    for (const status of ['inspecting', 'preparing'] as const) {
      view.rerender(
        <CodingWorkspaceControls defaultCheckout="worktree" draft={draftOf({ status })} onSelectFolder={vi.fn()} />
      )
      expect(row().className).toBe(chrome.className)
      expect(row().firstElementChild!.querySelector('.codicon')).toBeNull()
      expect(view.container.querySelectorAll('[role="status"]')).toHaveLength(1)
    }

    view.rerender(
      <CodingWorkspaceControls
        defaultCheckout="worktree"
        draft={{ intent: null, status: 'idle', revision: 2 }}
        onSelectFolder={vi.fn()}
      />
    )
    expect(row().firstElementChild!.querySelector('.codicon-folder')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Project: No project' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Work in/ })).toBeNull()
  })

  it.each([
    [{ mode: 'existing', existingPath: '/repo/.worktrees/task' }, 'task/real', 'Existing worktree · task/real'],
    [{ mode: 'existing', existingPath: '/repo/.worktrees/gone' }, 'gone', 'Existing worktree · gone'],
    [{ mode: 'worktree', base: 'release' }, 'New worktree · release', 'New worktree · release'],
    [{ mode: 'worktree', base: 'main' }, 'New worktree', 'New worktree'],
    [{ mode: 'current' }, 'Current checkout', 'Current checkout']
  ] as const)('summarises the choice %j', (choice, visible, accessible) => {
    mount(draftOf({ intent: { path: '/repo', ...choice } }))

    const trigger = screen.getByRole('button', { name: `Work in: ${accessible}` })

    expect(trigger.textContent).toBe(visible)
  })

  it('lets a new worktree pick its base branch, and only records the choice', async () => {
    mount(draftOf({ inspection: repo({ dirty: true }) }))

    fireEvent.keyDown(screen.getByRole('button', { name: 'Work in: New worktree' }), { key: 'Enter' })
    expect(screen.getByText('Uncommitted source changes are not copied into the new worktree.')).toBeTruthy()
    expect(screen.getByRole('menuitemradio', { name: 'New worktree' }).getAttribute('aria-checked')).toBe('true')

    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'From branch main' }), { key: 'ArrowRight' })
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'release' }))

    expect(mocks.select).toHaveBeenCalledExactlyOnceWith({ path: '/repo', mode: 'worktree', base: 'release' })
  })

  it('offers the existing checkouts with branch and path, and warns that they are shared', async () => {
    mount(draftOf({ intent: { path: '/repo', mode: 'existing' } }))

    fireEvent.keyDown(screen.getByRole('button', { name: 'Work in: Existing worktree' }), { key: 'Enter' })
    expect(screen.getByText('This checkout may be shared with other chats. Changes are not isolated.')).toBeTruthy()

    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Choose checkout' }), { key: 'ArrowRight' })
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'task/real · /repo/.worktrees/task' }))

    expect(mocks.select).toHaveBeenCalledExactlyOnceWith({
      path: '/repo',
      mode: 'existing',
      existingPath: '/repo/.worktrees/task'
    })
  })

  it('switches the checkout mode and drops a checkout chosen for the old one', () => {
    mount(draftOf({ intent: { path: '/repo', mode: 'existing', existingPath: '/repo/.worktrees/task' } }))

    fireEvent.keyDown(screen.getByRole('button', { name: /^Work in: Existing worktree/ }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Existing worktree' }))
    expect(mocks.select).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Current checkout' }))
    expect(mocks.select).toHaveBeenCalledExactlyOnceWith({ path: '/repo', mode: 'current', existingPath: undefined })
  })

  it('offers a folder that is not a Git checkout as a project folder only', () => {
    mount(
      draftOf({
        intent: { path: '/notes', mode: 'folder' },
        inspection: { path: '/notes', repoRoot: null, branch: null, dirty: false, branches: [], worktrees: [] }
      })
    )

    fireEvent.keyDown(screen.getByRole('button', { name: 'Work in: Project folder' }), { key: 'Enter' })
    expect(screen.getByRole('menuitemradio', { name: 'Project folder' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByRole('menuitemradio', { name: 'New worktree' })).toBeNull()
  })

  it('locks both menus once the checkout is prepared, and shows why a Send failed', () => {
    const cwd = '/repo/.worktrees/task-0123456789ab'

    mount(draftOf({ status: 'error', preparedPath: cwd, error: 'Send failed; retry the draft' }))

    const workIn = screen.getByRole('button', { name: 'Work in: New worktree' })

    expect(workIn.hasAttribute('disabled')).toBe(true)
    expect(workIn.querySelector('span')?.getAttribute('title')).toBe(cwd)
    expect(screen.getByRole('button', { name: /^Project:/ }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('alert').textContent).toContain('Send failed; retry the draft')
  })

  it('lists the sidebar projects by folder, searches all of them, and starts each on the default checkout', () => {
    $projectTree.set([
      ...Array.from({ length: PROJECT_MENU_LIMIT + 2 }, (_, index) => project(`p${index}`, `/work/p${index}`)),
      // Same folder as p0 (an auto project beside a named one), and the path-less Home bucket.
      project('auto', '/work/p0'),
      project('home', '')
    ])

    mount(draftOf({ intent: null, inspection: undefined, status: 'idle' }))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Project: No project' }), { key: 'Enter' })

    expect(mocks.refreshTree).not.toHaveBeenCalled()
    expect(screen.getByRole('menuitemradio', { name: 'No project' }).getAttribute('aria-checked')).toBe('true')
    // The menu stays short however many projects exist.
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(PROJECT_MENU_LIMIT + 1)
    expect(screen.queryByRole('menuitemradio', { name: /Project auto/ })).toBeNull()

    fireEvent.change(screen.getByRole('textbox', { name: 'Search projects' }), {
      target: { value: `p${PROJECT_MENU_LIMIT + 1}` }
    })
    fireEvent.click(screen.getByRole('menuitemradio', { name: new RegExp(`Project p${PROJECT_MENU_LIMIT + 1}`) }))

    expect(mocks.select).toHaveBeenCalledExactlyOnceWith({ path: `/work/p${PROJECT_MENU_LIMIT + 1}`, mode: 'worktree' })
  })

  it('asks for the project tree once when the window never loaded it, and can clear or browse', () => {
    const onSelectFolder = vi.fn()

    mount(draftOf(), { onSelectFolder })
    // No project row owns /repo here: the trigger names the folder.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Project: repo' }), { key: 'Enter' })
    expect(mocks.refreshTree).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('menuitemradio', { name: 'No project' }))
    expect(mocks.select).toHaveBeenCalledExactlyOnceWith(null)

    fireEvent.keyDown(screen.getByRole('button', { name: 'Project: repo' }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Browse…' }))
    expect(onSelectFolder).toHaveBeenCalledExactlyOnceWith()
  })

  it('names a folder the draft already runs in when no choice was made here', () => {
    mount(draftOf({ intent: null, inspection: undefined, status: 'idle' }), {
      targetPath: '/work/site/.worktrees/redesign'
    })

    expect(screen.getByRole('button', { name: 'Project: redesign' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Work in/ })).toBeNull()
  })
})
