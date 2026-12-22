import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef
} from 'react'

import { resolveShowEarlierAction, type TranscriptWindowValue } from './transcript-window'

// Units one step adds while the reader scrolls up. A whole pane page in one
// commit froze the scroll for up to half a second.
const EDGE_STEP = 80

interface EarlierStepsOptions {
  anchorBeforePrepend: () => void
  expandWindow: TranscriptWindowValue['expandWindow']
  growBudget: (budget: number, step: number) => number
  hiddenCount: number
  loadSettledRef: RefObject<boolean>
  olderAvailable: boolean
  paneVisible: boolean
  restoreFromBottomRef: RefObject<number | null>
  /** The chat this pane shows: a page requested for another one is dropped. */
  scope: string
  setRenderBudget: Dispatch<SetStateAction<number>>
  structuralSignature: string
  windowRequestRef: RefObject<object | null>
}

/**
 * "Show earlier" for a reader scrolling toward the top, in two parts. A store publication always
 * renders synchronously, so an older page arrives hidden under the unchanged budget; its rows then
 * mount in small transitions the wheel can interrupt.
 */
export function useEarlierSteps({
  anchorBeforePrepend,
  expandWindow,
  growBudget,
  hiddenCount,
  loadSettledRef,
  olderAvailable,
  paneVisible,
  restoreFromBottomRef,
  scope,
  setRenderBudget,
  structuralSignature,
  windowRequestRef
}: EarlierStepsOptions): () => void {
  const fetchRef = useRef<object | null>(null)
  // The transcript's shape when an older page was applied. Its rows commit later than the request
  // resolves, so the anchor stays owned until this shape has been replaced.
  const commitRef = useRef<string | null>(null)

  const mountStep = useCallback(() => {
    anchorBeforePrepend()
    startTransition(() => setRenderBudget(budget => growBudget(budget, EDGE_STEP)))
  }, [anchorBeforePrepend, growBudget, setRenderBudget])

  const structuralSignatureRef = useRef(structuralSignature)
  structuralSignatureRef.current = structuralSignature
  const mountStepRef = useRef(mountStep)
  mountStepRef.current = mountStep

  // The page's rows are in. Mount their first step, which spends the anchor; with nothing hidden the
  // list's layout effect already spent it, or the page added no height: drop it, or it would hold off
  // every later page.
  // eslint-disable-next-line hermes-desktop/no-atom-mirrored-ref -- request bookkeeping spent on the page's commit, not an atom mirror
  useEffect(() => {
    if (!paneVisible || commitRef.current === null || commitRef.current === structuralSignature) {
      return
    }

    commitRef.current = null

    if (hiddenCount > 0) {
      mountStepRef.current()
    } else if (loadSettledRef.current) {
      restoreFromBottomRef.current = null
    }
  }, [hiddenCount, loadSettledRef, paneVisible, restoreFromBottomRef, structuralSignature])

  useLayoutEffect(
    () => () => {
      fetchRef.current = null
      commitRef.current = null
    },
    [paneVisible, scope]
  )

  return useCallback(() => {
    const action = resolveShowEarlierAction(hiddenCount, olderAvailable)

    if (action === 'dom') {
      mountStep()
    }

    if (action !== 'window' || fetchRef.current || commitRef.current !== null || windowRequestRef.current) {
      return
    }

    const request = {}
    fetchRef.current = request

    // Anchored even though the page's own turns stay hidden: its last rows can belong to the reply
    // already on screen, which then grows above the reader in the store's commit.
    void Promise.resolve(
      expandWindow(() => {
        if (fetchRef.current === request) {
          commitRef.current = structuralSignatureRef.current
          anchorBeforePrepend()
        }
      })
    )
      .catch(() => false)
      .then(applied => {
        if (fetchRef.current !== request) {
          return
        }

        fetchRef.current = null

        if (applied === false && commitRef.current !== null) {
          commitRef.current = null
          restoreFromBottomRef.current = null
        }
      })
  }, [anchorBeforePrepend, expandWindow, hiddenCount, mountStep, olderAvailable, restoreFromBottomRef, windowRequestRef])
}
