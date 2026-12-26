import { ThreadPrimitive, useThreadRuntime } from '@assistant-ui/react'
import { useStore } from '@nanostores/react'
import { computed } from 'nanostores'
import {
  type ComponentProps,
  createContext,
  Fragment,
  memo,
  type ReactNode,
  use,
  useCallback,
  useMemo,
  useRef,
  useState
} from 'react'

import { useSessionView } from '@/app/chat/session-view'
import { ImageBubbleContext } from '@/hooks/use-media-image'
import { usePortalShell } from '@/store/shell-variant'
import { $showToolActivity } from '@/store/tool-activity'
import { $toolDisclosureStates, setToolDisclosureOpen } from '@/store/tool-view'
import { voiceTurnId, voiceTurnKey } from '@/store/voice-spoken-lines'

import { ToolRecordViewContext } from '../tool/fallback'

import { type ActivityRun, activityRuns, type ActivitySpan, spanHides } from './activity-runs'
import { contentHasVisibleText, messageContentText } from './content'
import { ReviewNoteGroup } from './review-note-group'
import { receiptRows, renderedRowIds, responseKeys, TranscriptRowKeysContext } from './row-keys'
import { TaskHistory } from './task-history'
import { threadMessageIndex } from './thread-message-index'
import { RunKeys } from './transcript-rows'
import { drawsText, foldedText, type FoldMessage, repliesText, turnFold } from './turn-fold'
import { type BoundFold, type FoldText, type TurnFoldLine, TurnFoldSummary, useOpenFolds } from './turn-fold-line'
import {
  ActivitySummary,
  finiteSeconds,
  type TurnWorkAction,
  type TurnWorkFold,
  turnWorkFold,
  TurnWorkFoldContext,
  type TurnWorkRow,
  turnWorkRow,
  type TurnWorkRun,
  type TurnWorkSpan,
  TurnWorkSummary
} from './turn-work-fold'
import { useTranscriptSelector } from './use-transcript-selector'
import { VoiceSpokenLines } from './voice-spoken-lines'
import { FoldToggleContext } from './work-fold-anchor'

interface GroupMessage {
  role: string
  content: unknown
  metadata?: { custom?: Record<string, unknown> }
  status?: { type: string }
}

/** Background deliveries continue the response without becoming human prompts. */
export function responseMessageRole(message: GroupMessage): string {
  const custom = message.metadata?.custom

  // A row its producer declared a notice (hydrated to a system row) is a delivery; a user row only when
  // hydration flagged it as a process notice stored before that declaration existed.
  const background =
    message.role === 'system'
      ? Boolean(custom?.asyncResult || custom?.asyncResultKind)
      : message.role === 'user' && custom?.legacyProcessNotice === true

  return background ? 'background' : message.role
}

/**
 * Whether the reply `messageId` answers a delivered result rather than a prompt. That turn cannot be
 * re-run: a resend is stored as the user's own message (`planReload` plans nothing), so its re-run
 * controls are not offered. A legacy notice stored as a user row is still resent.
 */
export function answersDeliveredResult(messages: readonly (GroupMessage & { id: string })[], messageId: string): boolean {
  for (let index = threadMessageIndex(messages, messageId) - 1; index >= 0; index -= 1) {
    const message = messages[index]!

    if (message.role === 'user') {
      return false
    }

    // A saved task list joins the response, but the reply still answers the prompt before it.
    if (message.metadata?.custom?.asyncResultKind === 'checkpoint') {
      continue
    }

    if (responseMessageRole(message) === 'background') {
      return true
    }
  }

  return false
}

/** The marker status.ts types a `review.summary` notice with (SystemMessage paints it). */
const REVIEW_NOTICE_RE = /^review:/

export const ResponseMessageIds = createContext<readonly string[]>([])

interface ResponseMessagesProps {
  components: ComponentProps<typeof ThreadPrimitive.MessageByIndex>['components']
  /** Whether Classic may fold the finished work. False for replies at the end of a page that starts
   *  after their prompt: nothing has closed them yet. The redesigned shell's lines never wait for that. */
  foldWork?: boolean
  /** The turn's messages, by id. Ids, not positions: older history loading in front of a turn
   *  moves every position after it, and a row addressed by position was rebuilt on each load. */
  ids: readonly string[]
}

interface ResponseRow {
  id: string
  checkpoint?: boolean
  role: string
  hasText: boolean
  rows: number[]
  /** A self-improvement review notice (SystemMessage's `review:` row). */
  review?: boolean
  /** A prompt's voice turn id: the turn its spoken lines (`VoiceSpokenLines`) belong to. A
   *  voice-aside row's is its turn's, with `voiceAsides` counting it among that turn's asides. */
  voiceTurn?: string
  voiceAsides?: number
}

interface ResponseSection {
  key: string
  checkpoints?: string[]
  ids: string[]
  assistantIds: string[]
  /** The durable rows the section's messages stand for. */
  rows: number[]
  response: boolean
  /** The user row the response answers, which times its work. */
  promptId?: string
  /** A run of self-improvement review notices. */
  review?: boolean
  voiceTurn?: string
  voiceAsides?: number
}

type ThreadMessages = readonly (GroupMessage & { id: string })[]

const messagesById = new WeakMap<ThreadMessages, Map<string, ThreadMessages[number]>>()

/** One id index per message list, shared by every row that reads that list. */
function messageById(messages: ThreadMessages, id: string) {
  let index = messagesById.get(messages)

  if (!index) {
    index = new Map(messages.map(message => [message.id, message]))
    messagesById.set(messages, index)
  }

  return index.get(id)
}

const isVoiceAside = (message: GroupMessage) => message.role === 'user' && message.metadata?.custom?.voiceAside === true

/**
 * The voice turn a user row's spoken lines belong to: a prompt's own, or, for a voice-aside row
 * (words said to Voice Chat while a turn worked), the turn it was said into and how many of its
 * asides this one makes it (`VoiceSpokenLine.asides`). Walks back only from an aside row.
 */
function voiceSlot(messages: ThreadMessages, message: ThreadMessages[number]) {
  if (!isVoiceAside(message)) {
    return { voiceTurn: voiceTurnId(message.id, message.metadata?.custom?.submissionId) }
  }

  let asides = 0

  for (let index = messages.indexOf(message); index >= 0; index -= 1) {
    const row = messages[index]!

    if (row.role !== 'user') {
      continue
    }

    if (!isVoiceAside(row)) {
      return { voiceAsides: asides, voiceTurn: voiceTurnId(row.id, row.metadata?.custom?.submissionId) }
    }

    asides += 1
  }

  return {}
}

const sameIds = (a: readonly string[], b: readonly string[]) =>
  a === b || (a.length === b.length && a.every((id, index) => id === b[index]))

/**
 * Keep message runtimes intact; only their visual container and footer are shared.
 *
 * memo() on the ids themselves: the list rebuilds its groups whenever the transcript changes
 * shape, and a turn whose own messages did not change must not re-render for it. With rows
 * addressed by position, every older page loading in front remounted each loaded reply (their keys
 * were positions), a freeze that grew with the transcript: 1s at 240 messages, 4s at 1,200.
 */
export const ResponseMessages = memo(
  function ResponseMessages({ components, foldWork = true, ids }: ResponseMessagesProps) {
    // Captions are kept per chat (a branch shares its parent's prompt ids, not its stored id).
    const chatId = useStore(useSessionView().$transcriptStoredId)
    const rowKeys = use(TranscriptRowKeysContext)
    const [sectionKeys] = useState(() => new RunKeys())
    const signature = useTranscriptSelector(({ messages }) => {
      const receipted = receiptRows(messages, message => responseMessageRole(message) === 'user')

      return JSON.stringify(
        ids.flatMap(id => {
          const message = messageById(messages, id)

          // A history replacement can notify this row before its parent updates ids.
          return message
            ? [
                {
                  id,
                  role: responseMessageRole(message),
                  checkpoint: message.metadata?.custom?.asyncResultKind === 'checkpoint',
                  hasText: contentHasVisibleText(message.content),
                  rows: [...renderedRowIds(message), ...(receipted.get(id) ?? [])],
                  ...(message.role === 'system' &&
                    REVIEW_NOTICE_RE.test(messageContentText(message.content)) && { review: true }),
                  ...(message.role === 'user' && voiceSlot(messages, message))
                }
              ]
            : []
        })
      )
    })

    const sections = useMemo(() => {
      const rows = JSON.parse(signature) as ResponseRow[]
      const result: ResponseSection[] = []
      let promptId: string | undefined

      for (const row of rows) {
        if (row.role === 'user') {
          promptId = row.id
        }

        const response = row.role === 'assistant' || row.role === 'background'
        const previous = result.at(-1)

        // Back-to-back review notices share one line (ReviewNoteGroup), like responses share a section.
        const section: ResponseSection =
          (response && previous?.response) || (row.review && previous?.review)
            ? previous!
            : {
                key: row.id,
                ids: [],
                assistantIds: [],
                rows: [],
                response,
                promptId,
                review: row.review,
                voiceAsides: row.voiceAsides,
                voiceTurn: row.voiceTurn
              }

        if (section !== previous) {
          result.push(section)
        }

        section.ids.push(row.id)
        if (row.checkpoint) {
          ;(section.checkpoints ??= []).push(row.id)
        }
        section.rows.push(...row.rows)

        if (row.role === 'assistant' && row.hasText) {
          section.assistantIds.push(row.id)
        }
      }

      // An older page can add replies in front of a section, and a finished turn is read again under its
      // stored ids: it stays the same section.
      const keys = sectionKeys.resolve(result.map(({ ids, rows }) => [...ids, ...rows.map(row => `row:${row}`)]))

      return result.map((section, index) => ({ ...section, key: keys[index]! }))
    }, [sectionKeys, signature])

    // Voice Chat's spoken lines (not its answer) sit under the prompt (or the voice aside) they
    // followed, and the ones said after the answer close the turn.
    const voiceTurnOf = (section: ResponseSection) =>
      section.voiceTurn && chatId ? voiceTurnKey(chatId, section.voiceTurn) : null

    const voiceTurns = sections.flatMap(section => {
      const turn = voiceTurnOf(section)

      return turn ? [{ asides: section.voiceAsides, turn }] : []
    })

    return [
      ...sections.map(section =>
        section.response ? (
          <ResponseMessageIds.Provider key={section.key} value={section.assistantIds}>
            <TurnWorkSection
              checkpoints={section.checkpoints}
              foldWork={foldWork}
              ids={section.ids}
              promptId={section.promptId}
              rows={section.rows}
            >
              {section.ids.map(id => (
                <ImageBubbleContext key={id} value={rowKeys.keyFor(id)}>
                  <ThreadPrimitive.Unstable_MessageById components={components} messageId={id} />
                </ImageBubbleContext>
              ))}
            </TurnWorkSection>
          </ResponseMessageIds.Provider>
        ) : section.review && section.ids.length > 1 ? (
          <ReviewNoteGroup components={components} ids={section.ids} key={section.key} />
        ) : (
          <Fragment key={section.key}>
            <ThreadPrimitive.Unstable_MessageById components={components} messageId={section.ids[0]!} />
            {voiceTurnOf(section) && (
              <VoiceSpokenLines asides={section.voiceAsides} placement="work" turnId={voiceTurnOf(section)!} />
            )}
          </Fragment>
        )
      ),
      ...voiceTurns.map(({ asides, turn }) => (
        <VoiceSpokenLines asides={asides} key={`voice-after:${turn}:${asides ?? 0}`} placement="after" turnId={turn} />
      ))
    ]
  },
  (previous, next) =>
    previous.components === next.components && previous.foldWork === next.foldWork && sameIds(previous.ids, next.ids)
)

/** One turn's fold inside a response section. */
export interface StretchWorkFold extends TurnWorkFold {
  /** The turn's place in the section, counting every turn with rows: its open state's lasting identity. Live
   *  bubbles and the stored rows that replace them carry different ids, but the same turns in order. */
  ordinal: number
}

/** The "Worked for" line of one run that made calls. */
interface WorkLine {
  /** The run's only piece of work, which its line then names. With notes or thoughts around it, it reads "Worked for". */
  action?: TurnWorkAction
  /** The reader's open state: the response, the turn in it, the line in that turn. Live and stored rows agree on all three. */
  disclosureId: string
  run: TurnWorkRun
}

function workLines(folds: readonly StretchWorkFold[], responseId: string): WorkLine[] {
  return folds.flatMap((fold, index) => {
    // The first line keeps the response's own id (an earlier open state still applies).
    const turnId = index ? `${responseId}:turn-${fold.ordinal}` : responseId
    let calls = 0

    return fold.runs
      .filter(run => run.calls > 0)
      .map((run, nth) => {
        const [action, ...others] = fold.actions.slice(calls, (calls += run.calls))

        return {
          ...(others.length || run.mixed ? {} : { action }),
          disclosureId: nth ? `${turnId}:run-${nth}` : turnId,
          run
        }
      })
  })
}

interface CachedTurnWorkRow {
  content: GroupMessage['content']
  custom: NonNullable<GroupMessage['metadata']>['custom']
  id: string
  row: TurnWorkRow
}

// Settled assistant messages keep their object identity while later turns stream tokens;
// caching their extracted work row avoids recomputing tool summaries and delegate rows on
// every token tick for every prior response in the transcript.
const settledWorkRowCache = new WeakMap<GroupMessage, CachedTurnWorkRow>()

function cachedTurnWorkRow(id: string, message: GroupMessage): TurnWorkRow {
  const custom = message.metadata?.custom
  const cached = settledWorkRowCache.get(message)

  if (cached && cached.id === id && cached.content === message.content && cached.custom === custom) {
    return cached.row
  }

  const row = turnWorkRow(id, Array.isArray(message.content) ? message.content : [], custom)
  settledWorkRowCache.set(message, { content: message.content, custom, id, row })

  return row
}
/**
 * A response section's folds, one per turn, as a JSON signature ('' when nothing
 * folds). Pure, so the hook below and its tests read the same rule.
 *
 * A background delivery (an async delegation result, a background process
 * notice) joins the section, but the turn it wakes is new work. Each stretch
 * between deliveries folds on its own and gets its own "Worked for" lines where
 * its work was, so the answer written before a delivery stays visible, and a
 * woken turn stopped before it wrote anything (a message sent to interrupt it)
 * still shows the work it did. A reply behind a hidden prompt
 * (ChatMessage.afterHiddenPrompt) starts a stretch the same way: its prompt
 * draws no row, but it is another turn.
 */
export function responseTurnWorkFoldSignature(
  messages: ThreadMessages,
  ids: readonly string[],
  promptId?: string,
  tail?: string
): string {
  const stretches: { rows: TurnWorkRow[]; start?: GroupMessage }[] = [
    { rows: [], start: promptId ? messageById(messages, promptId) : undefined }
  ]

  for (const id of ids) {
    const message = messageById(messages, id)

    if (message && responseMessageRole(message) === 'background') {
      stretches.push({ rows: [], start: message })

      continue
    }

    if (!message || message.role !== 'assistant') {
      continue
    }

    // Classic folds a whole turn only once it settles.
    if (id === tail || message.status?.type === 'running') {
      return ''
    }

    // A delivery row already opened this turn's stretch (stored history draws the wake's notice).
    if (message.metadata?.custom?.afterHiddenPrompt === true && stretches.at(-1)!.rows.length) {
      stretches.push({ rows: [], start: message })
    }

    stretches.at(-1)!.rows.push(cachedTurnWorkRow(id, message))

    // Only the settled reply carries a receipt. Even a viewer that missed the next
    // message.start must not fold this answer into the next turn's work.
    if (Array.isArray(message.metadata?.custom?.turnRowIds)) {
      stretches.push({ rows: [] })
    }
  }

  // Only turns with rows count: back-to-back deliveries open empty stretches live and stored history
  // need not draw alike.
  const folds: StretchWorkFold[] = stretches
    .filter(({ rows }) => rows.length)
    .flatMap(({ rows, start }, ordinal) => {
      const fold = turnWorkFold(rows, finiteSeconds(start?.metadata?.custom?.timelineTimestamp))

      return fold ? [{ ...fold, ordinal }] : []
    })

  return folds.length ? JSON.stringify(folds) : ''
}

/**
 * Where a response's finished work ends, as one value that changes only when
 * the fold would: the turn settling, a part arriving, a time landing. Its own
 * subscription, so a turn settling re-renders this container and never the
 * messages inside it (their elements come from the parent, unchanged).
 */
function useTurnWorkFolds(ids: readonly string[], promptId?: string): readonly StretchWorkFold[] {
  const signature = useTranscriptSelector(({ isRunning, messages }) =>
    responseTurnWorkFoldSignature(messages, ids, promptId, isRunning ? messages.at(-1)?.id : undefined)
  )

  return useMemo(() => (signature ? (JSON.parse(signature) as StretchWorkFold[]) : NO_FOLDS), [signature])
}

const NO_FOLDS: readonly StretchWorkFold[] = []

const BoundTurnWorkSummary = memo(function BoundTurnWorkSummary({
  line: { action, disclosureId, run },
  open
}: {
  line: WorkLine
  open: boolean
}) {
  const onFoldToggle = use(FoldToggleContext)

  const onToggle = useCallback(() => {
    onFoldToggle(!open)
    setToolDisclosureOpen(disclosureId, !open)
  }, [disclosureId, onFoldToggle, open])

  return (
    <TurnWorkSummary
      action={action}
      durationS={run.durationS}
      onToggle={onToggle}
      open={open}
      userDevice={run.userDevice}
    />
  )
})
/** Which of the given disclosures the reader opened, as one string that changes only when one of them does. */
function useOpenDisclosures(ids: readonly string[]): string {
  const key = ids.join('\n')
  const $open = useMemo(
    () => computed($toolDisclosureStates, states => key.split('\n').map(id => (states[id] ? '1' : '0')).join('')),
    [key]
  )

  return useStore($open)
}

interface TurnWorkSectionProps {
  checkpoints?: readonly string[]
  /** One element per id, in order. */
  children: readonly ReactNode[]
  foldWork: boolean
  ids: readonly string[]
  promptId?: string
  rows: readonly number[]
}

function TurnWorkSection(props: TurnWorkSectionProps) {
  return usePortalShell() ? <ActivitySection {...props} /> : <ClassicTurnWorkSection {...props} />
}

/** The chat an opened line belongs to. */
function useChatScope(): string {
  const view = useSessionView()
  const transcriptStoredId = useStore(view.$transcriptStoredId)
  const storedId = useStore(view.$storedId)
  const runtimeId = useStore(view.$runtimeId)

  // The selection names the stored chat before its runtime attaches; the transcript's own id after.
  return transcriptStoredId || storedId || runtimeId || ''
}

interface ResponseActivity {
  folds: readonly TurnFoldLine[]
  /** The response is still being written. */
  live: boolean
  runs: readonly ActivityRun[]
}

const NO_ACTIVITY: ResponseActivity = { folds: [], live: false, runs: [] }

interface Turn {
  messages: ThreadMessages[number][]
  /** What the turn answers: a prompt, a background result, or its own first reply after a hidden prompt. */
  start?: GroupMessage
}

/** A response's turns; the last may have no reply yet. A background result or a hidden prompt starts another
 *  one; a saved task list does not. */
function responseTurns(rows: readonly (null | ThreadMessages[number])[], prompt?: GroupMessage): Turn[] {
  const turns: Turn[] = [{ messages: [], start: prompt }]

  for (const message of rows) {
    const custom = message?.metadata?.custom

    if (!message || custom?.asyncResultKind === 'checkpoint') {
      continue
    }

    if (responseMessageRole(message) === 'background') {
      turns.push({ messages: [], start: message })
    } else if (message.role === 'assistant') {
      if (custom?.afterHiddenPrompt === true && turns.at(-1)!.messages.length) {
        turns.push({ messages: [], start: message })
      }

      turns.at(-1)!.messages.push(message)

      if (Array.isArray(custom?.turnRowIds)) {
        turns.push({ messages: [] })
      }
    }
  }

  return turns
}

/** The response's folds: one per finished turn, never the turn still being written. */
function responseFolds(
  turns: readonly Turn[],
  runs: readonly ActivityRun[],
  live: boolean,
  corrected: boolean
): TurnFoldLine[] {
  return (live ? turns.slice(0, -1) : turns).flatMap(({ messages, start }, index) => {
    const fold = messages.length ? turnFold(messages, runs, corrected && index === turns.length - 1) : null

    if (!fold) {
      return []
    }

    const rows = messages.map(message => cachedTurnWorkRow(message.id, message))
    // A page that starts inside the turn does not know when the turn began.
    const timed = start !== undefined || rows.some(row => row.durationS !== undefined)
    const durationS = timed
      ? turnWorkFold(rows, finiteSeconds(start?.metadata?.custom?.timelineTimestamp))?.durationS
      : undefined

    return [{ ...fold, ...(durationS ? { durationS } : {}) }]
  })
}

const finalReplies = new WeakMap<GroupMessage, boolean>()

/** A reply that has ended: not sealed between two steps, stopped, or cut off at a call. */
function isFinalReply(message: GroupMessage | null | undefined): boolean {
  if (message?.role !== 'assistant' || message.status?.type !== 'complete' || message.metadata?.custom?.interim === true) {
    return false
  }

  // Asked for every reply on screen on every token; a settled message keeps its identity.
  let final = finalReplies.get(message)

  if (final === undefined) {
    const parts: { text?: string; type?: string }[] = Array.isArray(message.content) ? message.content : []
    final = parts.findLast(part => part.type === 'tool-call' || (part.type === 'text' && drawsText(part)))?.type === 'text'
    finalReplies.set(message, final)
  }

  return final
}

/** Words sent mid-turn split its reply: the part above them goes on until the turn below them has ended. */
function sealedMidTurn(messages: ThreadMessages, reply: null | ThreadMessages[number] | undefined): boolean {
  for (let at = reply ? threadMessageIndex(messages, reply.id) : messages.length; at < messages.length; at += 1) {
    if (isFinalReply(messages[at]) || Array.isArray(messages[at]!.metadata?.custom?.turnRowIds)) {
      return false
    }
  }

  return Boolean(reply)
}

/** The lines and folds of a response, as one value that changes only when one would: never per streamed token. */
function useResponseActivity(
  ids: readonly string[],
  promptId?: string,
  checkpoints?: readonly string[]
): ResponseActivity {
  const project = useMemo(() => {
    // Saved task lists draw one row, at the last of them; the earlier ones are not there to end a stretch.
    const drawn = ids.filter(id => !checkpoints?.includes(id) || id === checkpoints.at(-1))
    let last:
      | undefined
      | { corrected: boolean; live: boolean; rows: readonly unknown[]; signature: string; tail?: string }

    return ({ isRunning, messages }: { isRunning: boolean; messages: readonly (GroupMessage & { id: string })[] }) => {
      const rows = drawn.map(id => messageById(messages, id) ?? null)
      const newest = isRunning ? messages.at(-1)?.id : undefined
      const tail = newest !== undefined && drawn.includes(newest) ? newest : undefined

      const reply = rows.findLast(row => row?.role === 'assistant')

      const live =
        (tail !== undefined && !isFinalReply(rows.at(-1))) ||
        reply?.status?.type === 'running' ||
        (isRunning && sealedMidTurn(messages, reply))

      const corrected = messages[threadMessageIndex(messages, ids.at(-1)!) + 1]?.role === 'user'

      // Every response on screen is asked on every token; only the one being written has changed.
      if (
        !last ||
        last.tail !== tail ||
        last.live !== live ||
        last.corrected !== corrected ||
        rows.some((row, index) => row !== last!.rows[index])
      ) {
        const runs = activityRuns(rows, tail)
        const turns = responseTurns(rows, promptId ? messageById(messages, promptId) : undefined)
        const activity: ResponseActivity = { folds: responseFolds(turns, runs, live, corrected), live, runs }
        last = { corrected, live, rows, signature: JSON.stringify(activity), tail }
      }

      return last.signature
    }
  }, [checkpoints, ids, promptId])

  const signature = useTranscriptSelector(project)

  return useMemo(() => JSON.parse(signature) as ResponseActivity, [signature])
}

const BoundActivitySummary = memo(function BoundActivitySummary({
  disclosureIds,
  foldId,
  open,
  run
}: {
  /** One per folded call: the line is open while any of them is. */
  disclosureIds: readonly string[]
  /** The finished turn it is inside. */
  foldId?: string
  open: boolean
  run: ActivityRun
}) {
  const onFoldToggle = use(FoldToggleContext)
  const thread = useThreadRuntime()

  const onToggle = useCallback(() => {
    // While a reply streams the chat keeps following it, whatever the reader opens above.
    if (open || !thread.getState().isRunning) {
      onFoldToggle(!open)
    }

    if (!open) {
      setToolDisclosureOpen(disclosureIds[0]!, true)

      return
    }

    // The turn may be open only because this line is: closing the line leaves the turn as it is.
    if (foldId) {
      setToolDisclosureOpen(foldId, true)
    }

    // An open row holds its line open, so closing the line lets go of the rows too.
    for (const id of [...disclosureIds, ...run.entries]) {
      if ($toolDisclosureStates.get()[id]) {
        setToolDisclosureOpen(id, false)
      }
    }
  }, [disclosureIds, foldId, onFoldToggle, open, run, thread])

  return (
    <ActivitySummary
      durationS={run.durationS}
      onToggle={onToggle}
      open={open}
      summary={run.summary}
      userDevice={run.userDevice}
    />
  )
})

/**
 * The redesigned shell's response: each stretch of work is one line that counts up (`activity-runs.ts`), and a
 * finished turn is one line above its final message (`turn-fold.ts`).
 */
function ActivitySection({ checkpoints, children, ids, promptId }: TurnWorkSectionProps) {
  const showToolActivity = useStore($showToolActivity)
  const found = useResponseActivity(ids, promptId, checkpoints)
  // A record outside a chat counts its own calls in one card (`ToolRun`).
  const recordView = use(ToolRecordViewContext)
  const { folds, live, runs } = showToolActivity && !recordView ? found : NO_ACTIVITY
  // Some providers number their calls from zero in every chat, so a call id alone is not enough.
  const scope = useChatScope()
  const disclosureIds = useMemo(() => runs.map(run => run.keys.map(key => `turn-work:${scope}:${key}`)), [runs, scope])
  const $open = useMemo(
    () =>
      computed($toolDisclosureStates, states =>
        runs
          .map((run, index) => ([...disclosureIds[index]!, ...run.entries].some(id => states[id]) ? '1' : '0'))
          .join('')
      ),
    [disclosureIds, runs]
  )
  const open = useStore($open)

  const boundFolds = useMemo(
    () =>
      folds.map((fold): BoundFold => ({
        disclosureIds: [
          ...fold.keys.map(key => `turn-fold:${scope}:${key}`),
          ...fold.runs.flatMap(run => disclosureIds[run]!),
          ...fold.entries
        ],
        fold
      })),
    [disclosureIds, folds, scope]
  )
  const root = useRef<HTMLDivElement>(null)
  const thread = useThreadRuntime()

  const text = useMemo<FoldText>(() => {
    const messages = () => thread.getState().messages as readonly FoldMessage[]

    return {
      hidden: fold => foldedText(fold, messages()),
      inView: ({ spans }, id) =>
        repliesText(messages().find(message => message.id === id)?.content, index => spanHides(spans[id]!, index))
    }
  }, [thread])

  const { open: openFolds, release } = useOpenFolds(boundFolds, live, root, text)

  const { above, context } = useMemo(() => {
    const above = new Map<string, ReactNode[]>()
    const lines: Record<string, Record<number, ReactNode>> = {}
    const activity: Record<string, ActivitySpan[]> = {}
    const folded = new Set<number>()
    const foldIds = new Map<number, string>()

    boundFolds.forEach((bound, index) => {
      const opened = openFolds[index] === '1'
      const { id, runs: held, spans } = bound.fold
      above.set(id, [<TurnFoldSummary bound={bound} key={`fold:${index}`} open={opened} release={release} />])

      held.forEach(run => foldIds.set(run, bound.disclosureIds[0]!))

      if (!opened) {
        held.forEach(run => folded.add(run))
        Object.entries(spans).forEach(([message, span]) => (activity[message] = [span]))
      }
    })

    runs.forEach((run, index) => {
      if (folded.has(index)) {
        return
      }

      const opened = open[index] === '1'
      const line = (
        // By place, not by call: a provider can reuse its call ids in every message.
        <BoundActivitySummary
          disclosureIds={disclosureIds[index]!}
          foldId={foldIds.get(index)}
          key={`line:${index}`}
          open={opened}
          run={run}
        />
      )

      if (run.inside) {
        ;(lines[run.id] ??= {})[run.at] = line
      } else {
        above.set(run.id, [...(above.get(run.id) ?? []), line])
      }

      for (const [id, span] of opened ? [] : Object.entries(run.spans)) {
        ;(activity[id] ??= []).push(span)
      }
    })

    return {
      above,
      context:
        runs.length || boundFolds.length
          ? // Not `folded`: rows outside a line still page (`ToolHistoryWindow`), whichever lines are closed.
            { activity, cutoffs: {}, folded: false, lateAfter: {}, lines, summaryOwned: NO_OWNED }
          : null
    }
  }, [boundFolds, disclosureIds, open, openFolds, release, runs])

  const grouped = checkpoints && checkpoints.length > 1 ? new Set(checkpoints) : null

  return (
    <TurnWorkFoldContext.Provider value={context}>
      <div className="flex min-w-0 flex-col gap-(--scaffold-block-gap)" data-slot="aui_response-group" ref={root}>
        {ids.flatMap((id, index): ReactNode[] => {
          if (!grouped?.has(id)) {
            return [...(above.get(id) ?? []), children[index]]
          }

          return id === checkpoints?.at(-1)
            ? [
                <TaskHistory count={grouped.size} key={id}>
                  {children.filter((_, i) => grouped.has(ids[i]!))}
                </TaskHistory>
              ]
            : []
        })}
      </div>
    </TurnWorkFoldContext.Provider>
  )
}

const NO_OWNED: ReadonlySet<string> = new Set()

/** Classic: a response's container, and the lines its turns' finished work folds into (`turn-work-fold.tsx`). */
function ClassicTurnWorkSection({ children, foldWork, ids, promptId, rows }: TurnWorkSectionProps) {
  // The work log is the tool feed: with `display.tool_progress` off there is no
  // log to fold, and the calls the user still has to see stay where they are.
  const showToolActivity = useStore($showToolActivity)
  const workFolds = useTurnWorkFolds(ids, promptId)
  const folds = showToolActivity && foldWork ? workFolds : NO_FOLDS
  // An opened fold stays open while the turn is re-read under other ids and
  // bubbles (`ResponseKeys`) and while the stored chat's runtime attaches: the
  // key is the response's lasting identity in the chat's stored session, plus
  // the line's place in it (`WorkLine`).
  const rowKeys = use(TranscriptRowKeysContext)
  const scope = useChatScope()
  const responseId = `turn-work:${scope}:${responseKeys.key(
    scope,
    ids.map(id => rowKeys.keyFor(id)),
    rows
  )}`
  const lines = useMemo(() => workLines(folds, responseId), [folds, responseId])
  const open = useOpenDisclosures(useMemo(() => lines.map(line => line.disclosureId), [lines]))

  const summaryOwned = useMemo(
    () =>
      new Set(
        lines.flatMap(({ action }) => (action?.toolName === 'delegate_task' && action.tasks?.length ? [action.id] : []))
      ),
    [lines]
  )

  const { above, context } = useMemo(() => {
    const above = new Map<string, ReactNode>()
    const inside: Record<string, Record<number, ReactNode>> = {}
    const notes: Record<string, number[]> = {}
    const shown: Record<string, TurnWorkSpan[]> = {}
    const opened = new Set(lines.filter((_, index) => open[index] === '1').map(line => line.run))

    for (const run of folds.flatMap(fold => fold.runs)) {
      for (const [id, at] of Object.entries(run.notes)) {
        ;(notes[id] ??= []).push(...at)
      }

      if (!run.calls || opened.has(run)) {
        for (const [id, span] of Object.entries(run.spans)) {
          ;(shown[id] ??= []).push(span)
        }
      }
    }

    for (const line of lines) {
      const { at, id, inside: between } = line.run
      const summary = <BoundTurnWorkSummary key={`turn-work-summary:${id}`} line={line} open={opened.has(line.run)} />

      // A run that opens its bubble draws above it: a bubble of nothing but folded work is hidden whole.
      if (between) {
        ;(inside[id] ??= {})[at] = summary
      } else {
        above.set(id, summary)
      }
    }

    return {
      above,
      context: folds.length
        ? {
            cutoffs: Object.assign({}, ...folds.map(fold => fold.cutoffs)),
            folded: opened.size < lines.length,
            lateAfter: Object.assign({}, ...folds.map(fold => fold.lateAfter)),
            lines: inside,
            notes,
            shown,
            summaryOwned
          }
        : null
    }
  }, [folds, lines, open, summaryOwned])

  return (
    <TurnWorkFoldContext.Provider value={context}>
      <div className="flex min-w-0 flex-col gap-(--scaffold-block-gap)" data-slot="aui_response-group">
        {/* Keyed siblings, never wrappers: a line appearing beside a message must not remount it. */}
        {ids.flatMap((id, index) => [above.get(id), children[index]])}
      </div>
    </TurnWorkFoldContext.Provider>
  )
}
