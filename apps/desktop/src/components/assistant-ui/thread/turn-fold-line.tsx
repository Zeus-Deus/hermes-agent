import { useThreadRuntime } from '@assistant-ui/react'
import { useStore } from '@nanostores/react'
import { computed } from 'nanostores'
import { memo, type RefObject, use, useCallback, useEffect, useMemo, useState } from 'react'

import { useSessionView } from '@/app/chat/session-view'
import { SCAFFOLD_LABEL_CLASS, SCAFFOLD_META_CLASS, ScaffoldRow } from '@/components/chat/scaffold-row'
import { DiffCount } from '@/components/ui/diff-count'
import { useI18n } from '@/i18n'
import { FIND_ROOT_SELECTOR } from '@/lib/find-in-page-scope'
import { foldCase } from '@/lib/find-text-match'
import { UNFOLD_EVENT } from '@/lib/reply-jump'
import { useStoreSelector } from '@/lib/use-session-slice'
import { cn } from '@/lib/utils'
import { $findInPage } from '@/store/find-in-page'
import { $threadJumpButtonVisibleBySession } from '@/store/thread-scroll'
import { $toolDisclosureStates, setToolDisclosureOpen } from '@/store/tool-view'

import { UserDeviceMark } from '../tool/user-device-badge'

import type { TurnFold } from './turn-fold'
import { formatWorkDuration } from './turn-work-fold'
import { FoldToggleContext } from './work-fold-anchor'

/** A single letter matches nearly every reply, so it would open the whole chat. */
const FINDS_LITTLE_RE = /^[ -~]?$/

/** List and heading marks, emphasis, code marks and link targets: written, but not in the text on screen. */
const MARKUP_RE = /\\([^\sA-Za-z0-9])|^\s*(?:[-+>]|#{1,6}|\d+[.)])\s+|\]\([^)\n]*\)|[*`~[\]]|(?<!\w)_+|_+(?!\w)/gm

/** A finished turn's fold with everything its line needs. */
export interface TurnFoldLine extends TurnFold {
  durationS?: number
}

/** A fold and the disclosures that hold it open: its own first, then the lines and rows inside it. */
export interface BoundFold {
  disclosureIds: readonly string[]
  fold: TurnFoldLine
}

/** Reads a fold's messages as they are now. */
export interface FoldText {
  hidden: (fold: TurnFold) => readonly string[]
  /** What the closed fold leaves in view of one of its messages. */
  inView: (fold: TurnFold, messageId: string) => string
}

const TEXT_BLOCKS = 'p, li, td, th, pre, blockquote, h1, h2, h3, h4, h5, h6'

const plain = (text: string) => foldCase(text.replace(MARKUP_RE, '$1').replace(/\s+/g, ' '))
const flat = (text: string) => foldCase(text.replace(/\s+/g, ' '))

const holds = (texts: readonly string[], query: string) =>
  texts.some(text => [flat(text), plain(text)].some(it => it.includes(flat(query))) || (plain(query) !== '' && plain(text).includes(plain(query))))

/**
 * A turn that just finished waits to fold while the reader is scrolled up: what they are reading would
 * vanish under them. It folds once they are back at the end, or when they close it themselves.
 */
function useReadingHold(folds: readonly BoundFold[], live: boolean) {
  const sessionId = useStore(useSessionView().$runtimeId)
  const reading = useStoreSelector($threadJumpButtonVisibleBySession, map => Boolean(sessionId && map[sessionId]))
  // While a turn runs: the folds of the turns before it, which stay as they are when it ends.
  const [earlier, setEarlier] = useState<null | readonly BoundFold[]>(null)
  // The calls of the folds held open. An older page can add calls to one, so any of them names it.
  const [held, setHeld] = useState<readonly string[]>([])

  if (earlier !== (live ? folds : null)) {
    const known = earlier?.flatMap(({ fold }) => fold.keys)
    const newest = folds.at(-1)?.fold.keys

    setEarlier(live ? folds : null)

    if (known && reading && newest && !newest.some(key => known.includes(key))) {
      setHeld([...held, ...newest])
    }
  } else if (!reading && held.length) {
    setHeld([])
  }

  const release = useCallback((keys: readonly string[]) => setHeld(now => now.filter(key => !keys.includes(key))), [])

  return { held: folds.map(({ fold }) => reading && fold.keys.some(key => held.includes(key))), release }
}

/** Which folds are open, one character each. Find-in-page opens the ones whose text it matches while it is up. */
export function useOpenFolds(
  folds: readonly BoundFold[],
  live: boolean,
  root: RefObject<HTMLElement | null>,
  text: FoldText
): { open: string; release: (keys: readonly string[]) => void } {
  const { held, release } = useReadingHold(folds, live)

  const $open = useMemo(() => {
    let searched = { hits: [] as boolean[], needle: '' }

    return computed([$toolDisclosureStates, $findInPage], (states, { active, query }) => {
      // Not mounted yet means a page that loads while the bar is up.
      const inScope = !root.current || root.current.closest(FIND_ROOT_SELECTOR)
      const needle = active && inScope && !FINDS_LITTLE_RE.test(query.trim()) ? query : ''

      // Stepping through the matches asks again with the same words.
      if (needle !== searched.needle) {
        searched = { hits: needle ? folds.map(({ fold }) => holds(text.hidden(fold), needle)) : [], needle }
      }

      return folds
        .map(({ disclosureIds }, index) => (disclosureIds.some(id => states[id]) || searched.hits[index] ? '1' : '0'))
        .join('')
    })
  }, [folds, root, text])

  const open = useStore($open)

  useEffect(() => {
    const element = root.current

    if (!element || !folds.length) {
      return
    }

    const openHolding = (target: Element | null | undefined, quoted: string) => {
      const message = target?.closest('[data-message-id]')
      const id = message?.getAttribute('data-message-id')
      const holding = id ? folds.find(({ fold }) => fold.spans[id]) : undefined
      const words = quoted.replace(/…$/, '').trim()

      // Words that cannot be found in view are taken to be inside.
      if (holding && (!message!.getClientRects().length || !holds([text.inView(holding.fold, id!)], words))) {
        setToolDisclosureOpen(holding.disclosureIds[0]!, true)
      }
    }

    // The match the reader stopped on stays in view when the bar closes; its mark is still there now.
    const unlisten = $findInPage.listen((now, before) => {
      if (before.active && !now.active) {
        const mark = element.querySelector('mark[data-find-active]')
        openHolding(mark, (mark?.closest(TEXT_BLOCKS) ?? mark?.closest('button') ?? mark)?.textContent ?? '')
      }
    })

    const onUnfold = (event: Event) => openHolding(event.target as Element, (event as CustomEvent<string>).detail)
    element.addEventListener(UNFOLD_EVENT, onUnfold)

    return () => {
      unlisten()
      element.removeEventListener(UNFOLD_EVENT, onUnfold)
    }
  }, [folds, root, text])

  return { open: [...open].map((state, index) => (held[index] ? '1' : state)).join(''), release }
}

/** "Worked for 3m 12s · 2 files changed +10 −3" */
export const TurnFoldSummary = memo(function TurnFoldSummary({
  bound,
  open,
  release
}: {
  bound: BoundFold
  open: boolean
  release: (keys: readonly string[]) => void
}) {
  const { t } = useI18n()
  const copy = t.assistant.thread
  const onFoldToggle = use(FoldToggleContext)
  const thread = useThreadRuntime()
  const { disclosureIds, fold } = bound
  const { durationS, files, userDevice } = fold

  const onToggle = useCallback(() => {
    // While a reply streams the chat keeps following it. Closing only ever lets go of the view.
    if (open || !thread.getState().isRunning) {
      onFoldToggle(!open)
    }

    if (!open) {
      setToolDisclosureOpen(disclosureIds[0]!, true)

      return
    }

    release(fold.keys)

    // A line or row opened inside holds the fold open, so closing it lets go of them too.
    for (const id of disclosureIds) {
      if ($toolDisclosureStates.get()[id]) {
        setToolDisclosureOpen(id, false)
      }
    }
  }, [disclosureIds, fold, onFoldToggle, open, release, thread])

  return (
    <div className="min-w-0" data-conversation-scaffold="" data-slot="aui_turn-work-summary" data-turn-fold="">
      <ScaffoldRow onToggle={onToggle} open={open}>
        <span className={cn(SCAFFOLD_LABEL_CLASS, 'shrink-0')}>
          {durationS ? copy.workedFor(formatWorkDuration(durationS)) : copy.worked}
        </span>
        {files && (
          <span className={cn(SCAFFOLD_META_CLASS, 'flex items-center gap-1.5')}>
            · {copy.filesChanged(files.count)}
            <DiffCount added={files.added} removed={files.removed} />
          </span>
        )}
        {userDevice && <UserDeviceMark />}
      </ScaffoldRow>
    </div>
  )
})
