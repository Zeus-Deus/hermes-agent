import { useStore } from '@nanostores/react'
import { useEffect, useMemo, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  dropdownMenuRow,
  DropdownMenuSearch,
  dropdownMenuSectionLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { useI18n } from '@/i18n'
import { displayPath, pathLeaf } from '@/lib/display-path'
import { FolderOpen } from '@/lib/icons'
import { $projectTree, projectRootCwd, refreshProjectTree } from '@/store/projects'

export const PROJECT_MENU_LIMIT = 5

interface CodingProjectPickerProps {
  /** The draft's folder: the chosen project, or one the draft got elsewhere. */
  path?: string
  disabled?: boolean
  onSelect: (path: null | string) => void
  onBrowse: () => void
}

/**
 * The Project menu of a new-chat draft. It lists the sidebar's projects (the
 * tree the active gateway already serves) by their working root; Browse reaches
 * any other folder. Choosing one never opens the project or moves the sidebar.
 */
export function CodingProjectPicker({ path, disabled, onSelect, onBrowse }: CodingProjectPickerProps) {
  const { t } = useI18n()
  const c = t.codingWorkspace
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const tree = useStore($projectTree)

  // The tree is loaded by the sidebar's Projects view; a window that never opened it asks once here.
  useEffect(() => {
    if (open && $projectTree.get().length === 0) {
      void refreshProjectTree().catch(() => undefined)
    }
  }, [open])

  // One row per folder: an auto project and a named one can share a root.
  const projects = useMemo(() => {
    const seen = new Set<string>()

    return tree.flatMap(node => {
      const root = projectRootCwd(node)

      if (!root || seen.has(root)) {
        return []
      }

      seen.add(root)

      return [{ id: node.id, name: node.label, path: root }]
    })
  }, [tree])

  const needle = search.trim().toLocaleLowerCase()
  const selected = projects.find(project => project.path === path)

  // The menu never grows with the project list: the first few matches plus the
  // current choice. Search narrows over every project.
  const matches = (
    needle ? projects.filter(p => `${p.name} ${p.path}`.toLocaleLowerCase().includes(needle)) : projects
  ).filter((project, index) => index < PROJECT_MENU_LIMIT || project === selected)

  const label = selected?.name ?? (path ? pathLeaf(path) || path : c.noProject)

  const choose = (value: string) => {
    if (!disabled && value !== (path ?? '')) {
      onSelect(value || null)
    }
  }

  return (
    <DropdownMenu onOpenChange={setOpen} open={open}>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={`${c.project}: ${label}`}
          className="min-w-0 shrink"
          disabled={disabled}
          size="inline"
          type="button"
          variant="text"
        >
          <span className="max-w-48 truncate font-normal">{label}</span>
          <Codicon name="chevron-down" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        aria-label={c.project}
        className="w-72 max-w-[calc(100vw-2rem)] p-0"
        side="top"
      >
        <DropdownMenuLabel className={dropdownMenuSectionLabel}>{c.project}</DropdownMenuLabel>
        {projects.length > 0 && (
          <DropdownMenuSearch
            aria-label={c.searchProjects}
            onValueChange={setSearch}
            placeholder={c.searchProjects}
            value={search}
          />
        )}
        <DropdownMenuRadioGroup onValueChange={choose} value={path ?? ''}>
          <DropdownMenuRadioItem className={dropdownMenuRow} disabled={disabled} value="">
            {c.noProject}
          </DropdownMenuRadioItem>
          {matches.map(project => (
            <DropdownMenuRadioItem
              className={dropdownMenuRow}
              disabled={disabled}
              key={project.id}
              value={project.path}
            >
              <span className="min-w-0">
                <span className="block truncate">{project.name}</span>
                <span className="block truncate text-(--ui-text-tertiary)" title={project.path}>
                  {displayPath(project.path)}
                </span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {needle && matches.length === 0 && (
          <DropdownMenuLabel className={dropdownMenuSectionLabel}>{c.noProjects}</DropdownMenuLabel>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem className={dropdownMenuRow} disabled={disabled} onSelect={onBrowse}>
          <FolderOpen />
          {c.browse}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
