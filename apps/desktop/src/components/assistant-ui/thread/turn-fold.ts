import { detectArtifact } from '@/lib/artifact-detect'
import { FILE_LINK_RE, preprocessMarkdown, stripReasoningBlocks } from '@/lib/markdown-preprocess'
import { drawnPreviewTargets, stripPreviewTargets } from '@/lib/preview-targets'
import { hasReadableReasoning } from '@/lib/reasoning-blocks'
import { isFileEditTool, isSilentTool } from '@/lib/tool-render-class'
import { toolResultRecord } from '@/lib/tool-result-metadata'
import { DIRECTIVE_WITH_BODY_RE, segmentTranscriptDirectives } from '@/lib/transcript-directives'

import { RICH_FENCE_LANGUAGES } from '../embeds/registry'
import { delegateRowsFromCall } from '../tool/delegate-model'
import {
  fileEditPath,
  inlineDiffFromResult,
  parseMaybeObject,
  toolEntryDisclosureId,
  type ToolPart
} from '../tool/fallback-model'
import { ranOnUserDevice } from '../tool/user-device-badge'

import { type ActivityRun, type ActivitySpan, callState, isDelivery, isKept, spanHides } from './activity-runs'
import { deriveChangedFiles } from './changed-files'
import { messageContentText, partText } from './content'

/**
 * A finished turn of the redesigned transcript: one "Worked for" line, then its final message.
 *
 * The line opens onto the turn as it read while it ran: what the agent said between steps, with the
 * activity lines (`activity-runs.ts`) still closed between it. Those open onto the steps.
 *
 * Folding is only for a turn that reached its end. One that was stopped, failed or cut off by a crash has
 * no final message to fold down to, so it stays as it was. In a finished turn these stay in view, in order, below the line:
 * its last reply, fuller ones that a shorter last reply followed, anything handed to the reader (a file,
 * an image, a plugin's card, a question, a message to another agent), subagents that failed or went to the
 * background, and a failure no later call got past.
 */

export interface FoldMessage {
  content: unknown
  id: string
  metadata?: { custom?: Record<string, unknown> }
  role: string
  status?: { type: string }
}

export interface TurnFold {
  /** Disclosure ids of the calls it holds: a row the reader opened keeps it open. */
  entries: string[]
  /** Lines changed by the edits it holds, which are out of view with it. */
  files?: { added: number; count: number; removed: number }
  /** The message its line goes above. */
  id: string
  /** Its calls: live bubbles and stored rows agree on them, never on positions. */
  keys: string[]
  /** What its calls outside any activity line are about, for find-in-page. */
  rows: string[]
  /** Which of the response's activity lines it holds. */
  runs: number[]
  spans: Record<string, ActivitySpan>
  userDevice: boolean
}

interface Entry {
  /** What the reader must not have to look for. */
  kept: boolean
  call?: ToolPart
  id: string
  index: number
  text?: string
}

/** A note longer than this can be the turn's real answer; progress notes run a sentence or three. */
export const FULL_ANSWER_LENGTH = 600

/** A `MEDIA:` file (rendered as a `#media:` link) or an inline image: something handed to the reader. */
export const DELIVERS_MEDIA_RE = /\]\(\s*#media:|!\[[^\]\n]*\]\(/

/** The characters a reader sees: no inline reasoning, link targets or layout whitespace. */
export const readLength = (text: string) =>
  stripReasoningBlocks(text)
    .replace(/\]\([^)\n]*\)/g, ']')
    .replace(/\s+/g, ' ')
    .trim().length

const FENCE_RE = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)^[ \t>]*\1/gm

const PREVIEW_LINK_RE = /\]\(\s*#preview[:/]/
const UNSEEN_RE = /<!--[\s\S]*?-->|[\u200b-\u200d\u2060\ufeff]/g

/** A text that draws a file, a plugin's card, a diagram or an artifact card. */
const handsOver = (text: string) =>
  DELIVERS_MEDIA_RE.test(text) ||
  drawnPreviewTargets(text).length > 0 ||
  PREVIEW_LINK_RE.test(stripPreviewTargets(text)) ||
  text.search(FILE_LINK_RE) >= 0 ||
  text.search(DIRECTIVE_WITH_BODY_RE) >= 0 ||
  text.split('\n').some(line => segmentTranscriptDirectives(line)?.some(({ kind }) => kind === 'directive')) ||
  [...text.matchAll(FENCE_RE)].some(
    ([, , language, code]) =>
      code!.trim() !== '' &&
      (RICH_FENCE_LANGUAGES.has(language!.trim().split(/\s/)[0]!.toLowerCase()) || detectArtifact(language, code))
  )

const drawn = new WeakMap<object, boolean>()

/** Whether a text part shows the reader anything: the renderer drops reasoning, citation marks and empty fences. */
export function drawsText(part: { text?: string }): boolean {
  let draws = drawn.get(part)

  if (draws === undefined) {
    const text = stripReasoningBlocks(part.text ?? '').replace(UNSEEN_RE, '')
    draws = readLength(text) > 0 && (readLength(preprocessMarkdown(text)) > 0 || handsOver(text))
    drawn.set(part, draws)
  }

  return draws
}

/** Subagents with news only their card has: they outlive the call, or one of them failed. */
const delegationKept = ({ args, result, toolCallId, toolName }: ToolPart) =>
  toolName === 'delegate_task' &&
  (parseMaybeObject(result).status === 'dispatched' ||
    delegateRowsFromCall(args, result, toolCallId).some(({ refused, status }) => refused || status === 'failed'))

/** The parts of a message that draw something, each marked if it stays in view by what it is. */
function messageEntries({ content, id }: FoldMessage): Entry[] {
  return (Array.isArray(content) ? content : []).flatMap((part, index): Entry[] => {
    if (part.type === 'text') {
      return drawsText(part) ? [{ id, index, kept: handsOver(part.text ?? ''), text: part.text }] : []
    }

    if (part.type === 'reasoning') {
      return hasReadableReasoning(part.text ?? '') ? [{ id, index, kept: false }] : []
    }

    if (part.type !== 'tool-call') {
      return [{ id, index, kept: true }]
    }

    if (isSilentTool(part.toolName) && !part.isError) {
      return []
    }

    const kept = part.toolName === 'clarify' || isDelivery(part) || isKept(part) || delegationKept(part)

    return [{ call: part, id, index, kept }]
  })
}

/** The texts of a turn, by reply. A model can think in the middle of one, which cuts its text in two: it ends at a call. */
function splitReplies(entries: readonly Entry[]): Entry[][] {
  const replies: Entry[][] = [[]]

  for (const entry of entries) {
    if (entry.text !== undefined) {
      replies.at(-1)!.push(entry)
    } else if (entry.call && replies.at(-1)!.length) {
      replies.push([])
    }
  }

  return replies.filter(reply => reply.length)
}

/** Marks what stays in view because of its place in the turn. */
function keepByPlace(entries: Entry[]): void {
  const written = splitReplies(entries)
  const length = (reply: Entry[]) => reply.reduce((sum, { text }) => sum + readLength(text!), 0)
  const keep = (reply?: Entry[]) => reply?.forEach(entry => (entry.kept = true))

  // Half of a reply that hands something over can say the opposite of the whole.
  written.filter(reply => reply.some(({ kept }) => kept)).forEach(keep)
  keep(written.at(-1))
  // "Full answer, one more call, Done."
  const shown = length(written.at(-1) ?? [])
  written.filter(reply => length(reply) > Math.max(FULL_ANSWER_LENGTH, shown)).forEach(keep)

  const recovered = entries.findLastIndex(({ call }) => call && callState(call) === 'done')

  entries.forEach((entry, index) => {
    entry.kept ||= index > recovered && entry.call !== undefined && callState(entry.call) !== 'done'
  })
}

function filesOf(calls: readonly ToolPart[]): Pick<TurnFold, 'files'> {
  const changed = deriveChangedFiles(calls)

  if (!changed.length) {
    return {}
  }

  return {
    files: {
      added: changed.reduce((sum, file) => sum + file.added, 0),
      count: changed.length,
      removed: changed.reduce((sum, file) => sum + file.removed, 0)
    }
  }
}

const unfinished = ({ metadata, status }: FoldMessage) =>
  status?.type === 'running' || status?.type === 'incomplete' || metadata?.custom?.interrupted === true

interface TurnParts extends Omit<TurnFold, 'rows' | 'runs'> {
  /** It stops on a step instead of a reply. */
  cut: boolean
  hidden: Entry[]
}

const readTurns = new WeakMap<FoldMessage, { messages: readonly FoldMessage[]; parts: TurnParts }>()

/** Finished messages keep their identity, so a turn is read once however long the reply after it streams. */
function turnParts(messages: readonly FoldMessage[]): TurnParts {
  const cached = readTurns.get(messages[0]!)

  if (cached?.messages.length === messages.length && messages.every((message, at) => message === cached.messages[at])) {
    return cached.parts
  }

  const entries = messages.flatMap(messageEntries)
  keepByPlace(entries)

  const hidden = entries.filter(entry => !entry.kept)
  const calls = hidden.flatMap(({ call }) => call ?? [])

  const spans: Record<string, ActivitySpan> = Object.fromEntries(
    messages.map(({ id }) => [id, { except: [], from: 0, to: Number.MAX_SAFE_INTEGER }])
  )

  entries.forEach(({ id, index, kept }) => kept && spans[id]!.except.push(index))

  const parts: TurnParts = {
    ...filesOf(calls),
    cut: entries.findLast(({ call, text }) => call ?? text)?.call !== undefined,
    entries: hidden.flatMap(({ call, id }) => (call ? [toolEntryDisclosureId(id, call)] : [])),
    hidden,
    id: messages[0]!.id,
    keys: hidden.flatMap(({ call, id, index }) => (call ? [call.toolCallId ?? `${id}:${index}`] : [])),
    spans,
    userDevice: calls.some(ranOnUserDevice)
  }

  readTurns.set(messages[0]!, { messages, parts })

  return parts
}

/**
 * The fold of one turn's messages, or null where it would not leave the transcript shorter to read.
 * `corrected`: the reader's own message ended it, so it may stop on a step.
 */
export function turnFold(
  messages: readonly FoldMessage[],
  runs: readonly ActivityRun[],
  corrected = false
): null | TurnFold {
  if (messages.some(unfinished)) {
    return null
  }

  const { cut, hidden, ...fold } = turnParts(messages)
  const inside = runs.flatMap((run, index) => (fold.spans[run.id] ? [index] : []))

  const lined = ({ id, index }: Entry) =>
    inside.some(run => {
      const span = runs[run]!.spans[id]

      return span !== undefined && spanHides(span, index)
    })

  const loose = hidden.filter(entry => !lined(entry))

  // A lone line or row is already as short as the fold's own line, and says more.
  if ((cut && !corrected) || !fold.keys.length || inside.length + loose.length < 2) {
    return null
  }

  const rows = loose.flatMap(({ call }) => Object.values(call ? parseMaybeObject(call.args) : {}))

  return {
    ...fold,
    rows: rows.flatMap(value => (typeof value === 'string' ? value.slice(0, MAX_ROW_TEXT) : [])),
    runs: inside
  }
}

/** Enough of an argument for the row's own title. */
const MAX_ROW_TEXT = 300

/** What a fold hides from find-in-page: its replies, and the calls that have no line of their own. */
export function foldedText({ rows, spans }: Pick<TurnFold, 'rows' | 'spans'>, messages: readonly FoldMessage[]): string[] {
  const texts = messages.flatMap(message => {
    const span = spans[message.id]

    return (span && Array.isArray(message.content) ? message.content : []).flatMap((part, index): string[] => {
      if (!spanHides(span!, index)) {
        return []
      }

      if (part.type === 'text') {
        return [part.text ?? '']
      }

      if (part.toolName === 'delegate_task') {
        return delegateRowsFromCall(part.args, part.result).map(({ goal }) => goal)
      }

      if (part.type !== 'tool-call' || !isFileEditTool(part.toolName)) {
        return []
      }

      const result = toolResultRecord(part)

      return [fileEditPath(parseMaybeObject(part.args), result), inlineDiffFromResult(result)]
    })
  })

  return [...rows, ...texts]
}

/** A message's text with a blank line where calls come between its replies, leaving out what `hidden` says. */
export function repliesText(content: unknown, hidden: (index: number) => boolean = () => false): string {
  if (!Array.isArray(content)) {
    return messageContentText(content)
  }

  const replies = ['']

  content.forEach((part, index) => {
    if (part?.type === 'tool-call') {
      replies.push('')
    } else if (!hidden(index)) {
      const text = partText(part)
      const said = replies.at(-1)!
      // Two texts with a thought between them are drawn apart.
      replies[replies.length - 1] = said + (/\S$/.test(said) && /^\S/.test(text) ? ' ' : '') + text
    }
  })

  return replies
    .map(reply => reply.trim())
    .filter(Boolean)
    .join('\n\n')
}
