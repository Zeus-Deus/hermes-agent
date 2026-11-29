import { StatusRow } from '@/components/chat/status-row'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { ErrorIcon } from '@/components/ui/error-state'
import { Loader } from '@/components/ui/loader'
import { useI18n } from '@/i18n'
import { displayPath, pathLeaf } from '@/lib/display-path'
import {
  type CodingWorkspaceDraft,
  type CodingWorkspaceIntent,
  selectCodingWorkspaceIntent
} from '@/store/coding-workspaces'

import { CodingProjectPicker } from './coding-project-picker'

/**
 * Chrome of the composer's "where am I working" strip: the header row of the
 * composer surface, closed by the surface hairline. The same classes as the
 * coding status row, which takes this place once the chat exists, so sending
 * does not move the row.
 */
export const workspaceRowClassName =
  'coding-status-bar min-h-7 rounded-t-[inherit] rounded-b-none border-b border-(--ui-stroke-tertiary) px-3.5 py-1.5 hover:bg-transparent'

interface CodingWorkspaceControlsProps {
  defaultCheckout: 'current' | 'worktree'
  draft: CodingWorkspaceDraft
  onSelectFolder: (path?: string) => void
  /** A folder the draft already runs in without a choice made here. */
  targetPath?: string
}

/**
 * Project and checkout menus of a new-chat draft. They record what the first
 * Send should do; nothing is created while choosing.
 */
export function CodingWorkspaceControls({
  defaultCheckout,
  draft,
  onSelectFolder,
  targetPath
}: CodingWorkspaceControlsProps) {
  const { t } = useI18n()
  const c = t.codingWorkspace
  const { inspection, intent } = draft
  const locked = draft.status === 'preparing' || Boolean(draft.preparedPath)
  const busy = draft.status === 'inspecting' || draft.status === 'preparing'
  const mainCheckout = inspection?.worktrees.find(tree => tree.isMain)

  const modeLabels = {
    worktree: c.newWorktree,
    existing: c.existingWorktree,
    current: c.currentCheckout,
    folder: c.projectFolder
  }

  const mode = inspection?.repoRoot ? (intent?.mode ?? 'worktree') : 'folder'
  const base = intent?.base ?? inspection?.branch ?? 'HEAD'
  const selectedCheckout = inspection?.worktrees.find(tree => tree.path === intent?.existingPath)

  const checkoutLabel =
    mode === 'existing' && intent?.existingPath ? selectedCheckout?.branch || pathLeaf(intent.existingPath) : null

  // The new worktree's base is worth a word only when it is not where the project stands.
  const branchDetail = base !== (inspection?.branch ?? 'HEAD') ? base : null
  const modeSummary = mode === 'worktree' && branchDetail ? `${modeLabels[mode]} · ${branchDetail}` : modeLabels[mode]
  const workInLabel = checkoutLabel ? `${modeLabels[mode]} · ${checkoutLabel}` : modeSummary

  const update = (next: CodingWorkspaceIntent | null) => {
    // A failure is painted on the row below from the draft itself.
    void selectCodingWorkspaceIntent(next).catch(() => undefined)
  }

  const treeLine = (tree: { branch: null | string; path: string }) =>
    `${tree.branch ?? c.detached} · ${displayPath(tree.path)}`

  return (
    <div
      className="grid min-w-0 rounded-t-[inherit] text-xs text-(--ui-text-secondary)"
      data-slot="coding-workspace-controls"
    >
      <StatusRow
        className={workspaceRowClassName}
        leading={
          busy ? (
            <Loader
              className="size-3.5 text-(--ui-text-tertiary)"
              label={draft.status === 'preparing' ? c.preparing : c.project}
            />
          ) : (
            <Codicon
              className="text-(--ui-text-tertiary)"
              name={inspection?.repoRoot ? 'git-branch' : 'folder'}
              size="0.8rem"
            />
          )
        }
      >
        <div className="flex min-w-0 flex-1 items-center gap-2" data-slot="coding-workspace-main">
          <CodingProjectPicker
            disabled={locked}
            onBrowse={() => onSelectFolder()}
            onSelect={path => update(path ? { path, mode: defaultCheckout } : null)}
            path={intent?.path ?? targetPath}
          />
          {intent && inspection && (
            <>
              <span aria-hidden className="text-(--ui-text-tertiary)">
                ·
              </span>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    aria-label={`${c.workIn}: ${workInLabel}`}
                    className="min-w-0 shrink"
                    disabled={locked}
                    size="inline"
                    type="button"
                    variant="text"
                  >
                    <span className="truncate font-normal" title={draft.preparedPath}>
                      {checkoutLabel ?? modeSummary}
                    </span>
                    <Codicon name="chevron-down" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  aria-label={c.workIn}
                  className="w-72 max-w-[calc(100vw-2rem)]"
                  side="top"
                >
                  <DropdownMenuLabel>{c.workIn}</DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    onValueChange={next => {
                      if (next !== intent.mode) {
                        update({ ...intent, mode: next as CodingWorkspaceIntent['mode'], existingPath: undefined })
                      }
                    }}
                    value={mode}
                  >
                    {(inspection.repoRoot ? (['worktree', 'existing', 'current'] as const) : (['folder'] as const)).map(
                      value => (
                        <DropdownMenuRadioItem
                          disabled={locked}
                          key={value}
                          onSelect={event => event.preventDefault()}
                          value={value}
                        >
                          {modeLabels[value]}
                        </DropdownMenuRadioItem>
                      )
                    )}
                  </DropdownMenuRadioGroup>
                  {inspection.repoRoot && mode === 'worktree' && (
                    <>
                      <DropdownMenuSub>
                        <DropdownMenuSubTrigger aria-label={`${c.base} ${base}`} disabled={locked}>
                          {c.base}
                          <span className="min-w-0 truncate text-(--ui-text-tertiary)">{base}</span>
                        </DropdownMenuSubTrigger>
                        <DropdownMenuSubContent className="max-w-[calc(100vw-2rem)]">
                          <DropdownMenuRadioGroup
                            onValueChange={next => update({ ...intent, base: next })}
                            value={base}
                          >
                            {[...new Set([base, ...inspection.branches])].map(branch => (
                              <DropdownMenuRadioItem disabled={locked} key={branch} value={branch}>
                                <span className="truncate">{branch}</span>
                              </DropdownMenuRadioItem>
                            ))}
                          </DropdownMenuRadioGroup>
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>
                      {inspection.dirty && (
                        <DropdownMenuLabel className="whitespace-normal font-normal">
                          {c.dirtyNotCopied}
                        </DropdownMenuLabel>
                      )}
                    </>
                  )}
                  {inspection.repoRoot && mode === 'existing' && (
                    <>
                      <DropdownMenuSub>
                        <DropdownMenuSubTrigger disabled={locked}>{c.selectCheckout}</DropdownMenuSubTrigger>
                        <DropdownMenuSubContent className="max-w-[calc(100vw-2rem)]">
                          <DropdownMenuRadioGroup
                            onValueChange={existingPath => update({ ...intent, existingPath })}
                            value={intent.existingPath ?? ''}
                          >
                            {inspection.worktrees.map(tree => (
                              <DropdownMenuRadioItem disabled={locked} key={tree.path} value={tree.path}>
                                <span className="truncate" title={tree.path}>
                                  {treeLine(tree)}
                                </span>
                              </DropdownMenuRadioItem>
                            ))}
                          </DropdownMenuRadioGroup>
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>
                      <DropdownMenuLabel className="whitespace-normal font-normal">{c.shared}</DropdownMenuLabel>
                    </>
                  )}
                  {inspection.repoRoot && mode === 'current' && mainCheckout && (
                    <DropdownMenuLabel className="whitespace-normal break-all font-normal">
                      {treeLine(mainCheckout)}
                    </DropdownMenuLabel>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          )}
        </div>
      </StatusRow>

      {draft.status === 'error' && draft.error && (
        <div
          className="flex items-start gap-2 border-b border-(--ui-stroke-tertiary) px-3.5 py-1.5 text-destructive"
          role="alert"
        >
          <ErrorIcon size="1rem" />
          <span>{draft.error}</span>
        </div>
      )}
    </div>
  )
}
