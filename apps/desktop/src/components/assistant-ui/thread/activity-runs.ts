import { hasReadableReasoning } from '@/lib/reasoning-blocks'
import { isTodoToolName } from '@/lib/todos'
import { effectiveToolCall } from '@/lib/tool-media-renderers'
import { CONNECTION_CARD_KEY, isFileEditTool, isSilentTool, keepsWhenWorkFolded } from '@/lib/tool-render-class'

import {
  completedSuccessfully,
  numberValue,
  parseMaybeObject,
  toolCallFailed,
  toolEntryDisclosureId,
  type ToolPart
} from '../tool/fallback-model'
import { summarizeToolRun } from '../tool/run-summary'
import { toolCardName } from '../tool/tool-step'
import { ranOnUserDevice } from '../tool/user-device-badge'

import { deliveryTargetFromCommand } from './agent-delivery'

/**
 * The redesigned transcript's work log: one line per stretch of work, live and settled.
 *
 * A stretch is everything between two things the reader has to see: prose, a file edit, a question,
 * a delegation, a delivered card. Thoughts, calls and failures the agent got past all join the line
 * already there, across every bubble the turn spans, so its count goes up instead of a new line
 * starting. Three things stay out as rows below it: the current step, calls still running, and a
 * failure nothing after it has recovered from.
 */

interface RunMessage {
  content: unknown
  id: string
  role: string
  status?: { type: string }
}

interface Step {
  call?: ToolPart
  completedAt?: number
  index: number
  startedAt?: number
  state: 'done' | 'failed' | 'pending'
}

/** A step, or null where something the reader has to see ends the stretch. */
type Item = null | Step

export interface ActivitySpan {
  /** Parts inside the span that stay in view. */
  except: number[]
  from: number
  to: number
}

export interface ActivityRun {
  /** The first part of the stretch, which is where its line goes. */
  at: number
  durationS?: number
  /** Disclosure ids of the folded calls: a row the reader opened keeps its line open. */
  entries: string[]
  id: string
  /** Something in view comes before it in that same message, so the line goes between the parts. */
  inside: boolean
  /** The folded calls, in order: live bubbles and stored rows agree on them, never on positions. Any of them
   *  names the line, since an older page or a slow parallel call can put a new one first. */
  keys: string[]
  spans: Record<string, ActivitySpan>
  summary: string
  userDevice: boolean
}

const STAYS_IN_PLACE = new Set(['clarify', 'delegate_task'])

/** "Messaged X" is said to the reader, though it may be sent through the terminal. */
export const isDelivery = ({ args, toolName }: Pick<ToolPart, 'args' | 'toolName'>) =>
  toolName === 'message_agent' ||
  (toolName === 'terminal' && Boolean(deliveryTargetFromCommand(String(parseMaybeObject(args).command ?? ''))))

const RUNS_COMMANDS = new Set(['process', 'process_manage', 'terminal'])

/** Of a command, or of the background process a call asked about. One the agent killed did not fail. */
function exitCode({ args, result, toolName }: Pick<ToolPart, 'args' | 'result' | 'toolName'>): number {
  // A reloaded chat has a tool loaded on demand under the bridge's name.
  if (!RUNS_COMMANDS.has(effectiveToolCall({ args, toolName }).toolName ?? '')) {
    return 0
  }

  const { completion_reason, exit_code } = parseMaybeObject(result)

  return completion_reason === 'killed' ? 0 : (numberValue(exit_code ?? 0) ?? 0)
}

const seconds = (value: unknown) => (typeof value === 'number' && value > 0 ? value : undefined)

/** What the line counts as failed. Exit 1 is usually a search without matches or a false test, so it is
 *  not counted once the agent got past it; as the last word of a stretch it stays in view (`callItem`). */
const failed = (tool: Pick<ToolPart, 'args' | 'isError' | 'result' | 'toolName'>) =>
  toolCallFailed(tool) || ![0, 1].includes(exitCode(tool))

/** Cards and app replies that stay out of a line. An app call still running is a step like any other. */
export function isKept({ args, result, toolName }: ToolPart): boolean {
  const card = toolCardName(toolName, args)
  const runningAppCall = card === CONNECTION_CARD_KEY && toolName !== 'manage_connections' && result === undefined

  return !runningAppCall && keepsWhenWorkFolded({ result, toolName: card })
}

/** A nonzero exit is not a success here even where the row draws it neutral. */
export function callState(part: ToolPart): Step['state'] {
  if (part.result === undefined && part.completedAt === undefined && !part.isError) {
    return 'pending'
  }

  const unfinished = part.result === undefined && !part.interrupted
  const exited = exitCode(part) !== 0

  return exited || (!completedSuccessfully(part) && (unfinished || failed(part))) ? 'failed' : 'done'
}

function callItem(part: ToolPart, index: number): Item | undefined {
  const { toolName } = part

  if (isTodoToolName(toolName) || (isSilentTool(toolName) && !part.isError)) {
    return undefined
  }

  if (isFileEditTool(toolName) || STAYS_IN_PLACE.has(toolName) || isDelivery(part) || isKept(part)) {
    return null
  }

  return {
    call: part,
    completedAt: seconds(part.completedAt),
    index,
    startedAt: seconds(part.timestamp),
    state: callState(part)
  }
}

// The live message is read again on every token, and a turn's finished thoughts can be long.
const readableThoughts = new WeakSet<object>()

function isReadable(thought: { text?: string }): boolean {
  if (readableThoughts.has(thought)) {
    return true
  }

  const readable = hasReadableReasoning(thought.text ?? '')

  if (readable) {
    readableThoughts.add(thought)
  }

  return readable
}

const itemCache = new WeakMap<object, readonly Item[]>()

function messageItems(content: unknown): readonly Item[] {
  if (!Array.isArray(content)) {
    return [null]
  }

  const cached = itemCache.get(content)

  if (cached) {
    return cached
  }

  const items = content.flatMap((part, index): Item[] => {
    if (part.type === 'tool-call') {
      const item = callItem(part, index)

      return item === undefined ? [] : [item]
    }

    if (part.type === 'reasoning') {
      const at = seconds(part.timestamp)

      return isReadable(part)
        ? [{ completedAt: seconds(part.completedAt) ?? at, index, startedAt: at, state: 'done' }]
        : []
    }

    // assistant-ui opens an empty text part after a call; it draws nothing.
    return part.type === 'text' && !part.text?.trim() ? [] : [null]
  })

  itemCache.set(content, items)

  return items
}

interface OpenRun {
  inside: boolean
  steps: (Step & { id: string })[]
}

const summaries = new WeakMap<ToolPart, { calls: readonly ToolPart[]; summary: string }>()

/** Asked again on every streamed token, for runs of hundreds of calls that did not change. */
function runSummary(calls: readonly ToolPart[]): string {
  const cached = summaries.get(calls[0]!)

  if (cached?.calls.length === calls.length && calls.every((call, index) => call === cached.calls[index])) {
    return cached.summary
  }

  const summary = summarizeToolRun(calls, false, failed)
  summaries.set(calls[0]!, { calls, summary })

  return summary
}

function closeRun({ inside, steps }: OpenRun, live: boolean, running: boolean): ActivityRun[] {
  const recovered = steps.findLastIndex(step => step.call && step.state === 'done')

  const inView = (step: Step, index: number) =>
    (running && step.state === 'pending') ||
    (live && index === steps.length - 1) ||
    (step.state !== 'done' && index > recovered)

  const folded = steps.filter((step, index) => !inView(step, index))
  const calls = folded.flatMap(step => step.call ?? [])

  // Thoughts alone, or a lone call, are already one line each.
  if (!calls.length || folded.length < 2) {
    return []
  }

  const spans: Record<string, ActivitySpan> = {}

  steps.forEach((step, index) => {
    const span = (spans[step.id] ??= { except: [], from: step.index, to: step.index })
    span.to = step.index

    if (inView(step, index)) {
      span.except.push(step.index)
    }
  })

  const first = steps[0]!
  const end = folded.at(-1)!.completedAt
  const durationS = !live && first.startedAt && end ? Math.round(end - first.startedAt) : 0

  return [
    {
      at: first.index,
      entries: folded.flatMap(step => (step.call ? [toolEntryDisclosureId(step.id, step.call)] : [])),
      id: first.id,
      inside,
      keys: folded.flatMap(step => (step.call ? [step.call.toolCallId ?? `${step.id}:${step.index}`] : [])),
      spans,
      summary: runSummary(calls),
      userDevice: calls.some(ranOnUserDevice),
      ...(durationS > 0 ? { durationS } : {})
    }
  ]
}

/** The lines of one response. `tail` is the message still being written, if the turn is running. */
export function activityRuns(messages: readonly (null | RunMessage)[], tail?: string): ActivityRun[] {
  const runs: ActivityRun[] = []
  let open: null | OpenRun = null
  // A prompt queued mid-turn is the last message, so the reply's own status counts too.
  const last = messages.at(-1)
  const live = last?.role === 'assistant' && (last.id === tail || last.status?.type === 'running')

  const close = (current = false) => {
    if (open) {
      runs.push(...closeRun(open, current, live))
    }

    open = null
  }

  for (const message of messages) {
    if (message?.role !== 'assistant') {
      close()

      continue
    }

    let shown = false

    for (const item of messageItems(message.content)) {
      if (!item) {
        close()
        shown = true

        continue
      }

      open ??= { inside: shown, steps: [] }
      ;(open as OpenRun).steps.push({ ...item, id: message.id })
    }

    // A stopped or failed reply ends in its own notice.
    if (message.status?.type === 'incomplete') {
      close()
    }
  }

  close(live)

  return runs
}

export const spanHides = (span: ActivitySpan, index: number) =>
  index >= span.from && index <= span.to && !span.except.includes(index)
