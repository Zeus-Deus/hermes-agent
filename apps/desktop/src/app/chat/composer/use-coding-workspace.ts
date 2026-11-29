import { useStore } from '@nanostores/react'
import { computed } from 'nanostores'

import { useI18n } from '@/i18n'
import { selectDesktopPaths } from '@/lib/desktop-fs'
import {
  $codingWorkspaceDraft,
  $codingWorkspacePrefs,
  codingWorkspaceDraftProfile,
  codingWorkspaceOwnsDraft,
  codingWorkspacePrefsFor,
  enableCodingWorkspaceControls,
  selectCodingWorkspaceIntent
} from '@/store/coding-workspaces'
import { $gateway } from '@/store/gateway'
import { notifyError } from '@/store/notifications'
import { $activeGatewayProfile, $newChatConnectionId, $newChatProfile, $newChatRoute } from '@/store/profile'
import { $connection, $newChatWorkspaceTarget } from '@/store/session'

// Who the next new chat belongs to: "1"/"0" (this window's gateway owns it) + its
// profile, as one string so an unchanged answer never re-renders. The inputs are
// everything resolveNewChatOwnerRoute reads.
const $draftOwner = computed(
  [$gateway, $connection, $activeGatewayProfile, $newChatConnectionId, $newChatProfile, $newChatRoute],
  () => `${codingWorkspaceOwnsDraft() ? '1' : '0'}${codingWorkspaceDraftProfile()}`
)

/**
 * The project/checkout choice of a new-chat draft, for the composer that shows
 * it. Presentation only: the checkout is prepared by the first Send
 * (prepareCodingWorkspaceForSend), never here.
 */
export function useCodingWorkspace(fresh: boolean) {
  const { t } = useI18n()
  const draft = useStore($codingWorkspaceDraft)
  const prefs = useStore($codingWorkspacePrefs)
  const owner = useStore($draftOwner)
  const target = useStore($newChatWorkspaceTarget)
  const available = fresh && owner.startsWith('1')
  const { defaultCheckout, showControls } = codingWorkspacePrefsFor(owner.slice(1), prefs)
  const visible = available && Boolean(draft.controlsEnabled || draft.intent || showControls)

  const selectFolder = async (path?: string) => {
    if (!available) {
      return
    }

    const revision = $codingWorkspaceDraft.get().revision

    try {
      const selected =
        path ??
        (await selectDesktopPaths({ directories: true, multiple: false, title: t.codingWorkspace.workInProject }))[0]

      // The folder dialog can stay open across a new chat: that draft did not ask for this folder.
      if (!selected || $codingWorkspaceDraft.get().revision !== revision) {
        return
      }

      await selectCodingWorkspaceIntent({ path: selected, mode: defaultCheckout })
    } catch (error) {
      notifyError(error, t.codingWorkspace.folderFailed)
    }
  }

  return {
    available,
    defaultCheckout,
    draft,
    enable: enableCodingWorkspaceControls,
    selectFolder,
    /** A folder the draft already runs in without a choice made here (a sidebar "+", the folder chooser). */
    targetPath: typeof target === 'string' ? target : undefined,
    visible
  }
}
