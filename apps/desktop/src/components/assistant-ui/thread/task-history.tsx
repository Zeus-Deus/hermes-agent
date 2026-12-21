import { createContext, type PropsWithChildren, useState } from 'react'

import { SCAFFOLD_GLYPH_CLASS, SCAFFOLD_LABEL_CLASS, ScaffoldRow } from '@/components/chat/scaffold-row'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'

export const InTaskHistory = createContext(false)

/** Group the display only. Each checkpoint still mounts its own stored message,
 * timestamp and original text when opened, even after an older page arrives. */
export function TaskHistory({ children, count }: PropsWithChildren<{ count: number }>) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)

  return (
    <div className="w-full min-w-0 self-start" data-task-checkpoint="">
      <div data-conversation-scaffold="">
        <ScaffoldRow onToggle={() => setOpen(!open)} open={open}>
          <span className={SCAFFOLD_GLYPH_CLASS}>
            <Codicon name="checklist" size="0.875rem" />
          </span>
          <span className={SCAFFOLD_LABEL_CLASS}>
            {t.settings.subpages.safetyCheckpoints} · {count}
          </span>
        </ScaffoldRow>
      </div>
      {open && <InTaskHistory value>{children}</InTaskHistory>}
    </div>
  )
}
