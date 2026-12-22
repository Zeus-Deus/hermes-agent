import { useAuiState } from '@assistant-ui/react'
import { useStore } from '@nanostores/react'
import { createContext, type PropsWithChildren, use, useMemo, useState } from 'react'

import { useSessionView } from '@/app/chat/session-view'
import { setThemeCall } from '@/components/assistant-ui/theme-picker/args'
import { deliveryTargetFromCommand } from '@/components/assistant-ui/thread/agent-delivery'
import { TurnWorkFoldContext } from '@/components/assistant-ui/thread/turn-work-fold'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'
import { toolLabels } from '@/lib/connector-tools'
import { useStoreSelector, useStoresSelector } from '@/lib/use-session-slice'
import { usePortalShell } from '@/store/shell-variant'
import { $threadJumpButtonVisibleBySession } from '@/store/thread-scroll'
import { $dismissedToolRows } from '@/store/tool-dismiss'
import { $toolDisclosureStates } from '@/store/tool-view'

import {
  completedSuccessfully,
  isPreviewableTarget,
  isSilentTool,
  parseMaybeObject,
  selectMessageRunning,
  toolEntryDisclosureId,
  type ToolPart,
  toolPreviewOutcome
} from './fallback-model'
import { isRunBreakingTool } from './tool-step'

// A single reply can outweigh the whole thread budget. Count across runs: a
// thought, edit or question between two batches must not restart the budget.
const PAGE = 24
const ROUTINE = new Set(['read_file', 'list_files', 'search_files', 'execute_code', 'terminal', 'process_manage'])
const pageable = new WeakMap<ToolPart, boolean>()

// New tools, missing results, deliverables and anything requiring attention
// stay mounted. Do not parse large immutable results again on every delta.
function routineSuccess(part: ToolPart): boolean {
  if (!ROUTINE.has(part.toolName) || part.result == null || part.isError || part.interrupted || part.innerToolName) {
    return false
  }

  const args = parseMaybeObject(part.args)

  if (toolLabels(args).length || (typeof args.command === 'string' && deliveryTargetFromCommand(args.command))) {
    return false
  }

  const result = parseMaybeObject(part.result)
  const { status, previewTarget } = toolPreviewOutcome(part)

  return (
    status === 'success' &&
    (result.exit_code == null || Number(result.exit_code) === 0) &&
    !isPreviewableTarget(previewTarget)
  )
}

function canPage(part: ToolPart): boolean {
  const cached = pageable.get(part)

  if (cached !== undefined) {
    return cached
  }

  const value = routineSuccess(part)
  pageable.set(part, value)

  return value
}

/** Rows the redesigned shell folds behind one run line: three or more finished
 *  calls in a row, as `ToolGroupSlot` splits them. That line pages its own rows,
 *  so they neither spend this budget nor get hidden from the opened run. */
function rowsInFoldedRuns(parts: readonly { type: string }[], running: boolean): ReadonlySet<number> {
  const folded = new Set<number>()
  let run: number[] = []

  const close = () => {
    if (run.length >= 3) {
      run.forEach(index => folded.add(index))
    }

    run = []
  }

  parts.forEach((part, index) => {
    const tool = part.type === 'tool-call' ? (part as ToolPart) : null

    if (
      tool &&
      !(running && index === parts.length - 1) &&
      !isRunBreakingTool(tool.toolName, tool.args) &&
      !setThemeCall(tool.toolName, parseMaybeObject(tool.args) as never) &&
      !isSilentTool(tool.toolName) &&
      completedSuccessfully(tool)
    ) {
      run.push(index)
    } else {
      close()
    }
  })
  close()

  return folded
}

interface HistoryWindow {
  hidden: ReadonlySet<number>
  first: number
  reveal: () => void
}

export const ToolHistoryContext = createContext<HistoryWindow | null>(null)

/** Only the rendered rows are windowed. The runtime, tool indices, approvals,
 *  copy operations and the finished turn's work fold see the original message. */
export function ToolHistoryWindow({ children, messageId }: PropsWithChildren<{ messageId: string }>) {
  const folded = use(TurnWorkFoldContext)?.folded
  const parts = useAuiState(s => (!folded && s.message.content.length > PAGE ? s.message.content : null))
  const portal = usePortalShell()
  const running = useAuiState(selectMessageRunning)
  const candidates = useMemo(() => {
    if (!parts) {
      return []
    }

    const inRun = portal ? rowsInFoldedRuns(parts, running) : null

    return parts.flatMap((part, index) =>
      part.type === 'tool-call' && !inRun?.has(index) && canPage(part)
        ? [{ index, id: toolEntryDisclosureId(messageId, part) }]
        : []
    )
  }, [messageId, parts, portal, running])
  const sessionId = useStore(useSessionView().$runtimeId)
  const reading = useStoreSelector($threadJumpButtonVisibleBySession, map =>
    Boolean(candidates.length && sessionId && map[sessionId])
  )
  const [budget, setBudget] = useState(PAGE)
  const [anchor, setAnchor] = useState<number | null>(null)
  const boundary = candidates.at(-budget)?.index ?? 0

  // Do not slide rows out from under a reader when another call arrives.
  if (reading && anchor === null) {
    setAnchor(boundary)
  } else if (!reading && anchor !== null) {
    setAnchor(null)
  }

  const cut = Math.min(boundary, anchor ?? Infinity)
  const signature = useStoresSelector([$toolDisclosureStates, $dismissedToolRows], () => {
    if (!cut) {
      return ''
    }

    const open = $toolDisclosureStates.get()
    const dismissed = $dismissedToolRows.get()

    return candidates
      .filter(({ index, id }) => index < cut && !open[id] && !dismissed[id])
      .map(row => row.index)
      .join(',')
  })
  const value = useMemo(() => {
    if (!signature) {
      return null
    }

    const indices = signature.split(',').map(Number)

    return {
      hidden: new Set(indices),
      first: indices[0],
      reveal: () => {
        setBudget(current => current + PAGE)
        setAnchor(indices.at(-PAGE) ?? 0)
      }
    }
  }, [signature])

  return <ToolHistoryContext.Provider value={value}>{children}</ToolHistoryContext.Provider>
}

export function EarlierToolSteps({ history }: { history: HistoryWindow }) {
  const { t } = useI18n()

  return (
    <Button
      className="mb-1 w-fit px-0 text-muted-foreground"
      data-older-tool-steps=""
      onClick={history.reveal}
      size="xs"
      type="button"
      variant="ghost"
    >
      <Codicon name="chevron-up" size="0.8rem" />
      {t.sidebar.loadOlder} · {t.sidebar.toolCallCount(Math.min(PAGE, history.hidden.size))}
    </Button>
  )
}
