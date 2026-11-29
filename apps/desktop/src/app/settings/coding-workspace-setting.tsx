import { useStore } from '@nanostores/react'

import { SegmentedControl } from '@/components/ui/segmented-control'
import { useI18n } from '@/i18n'
import { $codingWorkspacePrefs, codingWorkspacePrefsFor, setCodingWorkspacePrefs } from '@/store/coding-workspaces'
import { $settingsScopeProfile } from '@/store/settings-scope'

import { ListRow, ToggleRow } from './primitives'

/**
 * Device-local, per profile (not config.yaml): whether a new chat of the
 * profile being edited shows the Project and checkout pickers above its input,
 * and which checkout they preselect.
 */
export function CodingWorkspaceSetting() {
  const { t } = useI18n()
  const c = t.codingWorkspace
  const profile = useStore($settingsScopeProfile)
  const prefs = codingWorkspacePrefsFor(profile, useStore($codingWorkspacePrefs))

  return (
    <>
      <ToggleRow
        checked={prefs.showControls}
        description={c.showControlsDescription}
        label={c.showControls}
        onChange={showControls => setCodingWorkspacePrefs(profile, { showControls })}
      />
      {prefs.showControls && (
        <ListRow
          action={
            <SegmentedControl
              onChange={defaultCheckout => setCodingWorkspacePrefs(profile, { defaultCheckout })}
              options={[
                { id: 'worktree', label: c.newWorktree },
                { id: 'current', label: c.currentCheckout }
              ]}
              value={prefs.defaultCheckout}
            />
          }
          title={c.workIn}
        />
      )}
    </>
  )
}
