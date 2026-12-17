import { type AssistantState, useAuiState } from '@assistant-ui/react'
import { useMemo } from 'react'

type Transcript = Pick<AssistantState['thread'], 'extras' | 'isRunning' | 'messages'>

// Assistant UI republishes the array on composer edits, but reuses the
// individual message states. Compare references once per client publication,
// starting at the tail where a streamed delta normally differs.
const snapshots = new WeakMap<AssistantState, { input: Transcript; value: Transcript }>()

function sameMessages(a: Transcript['messages'], b: Transcript['messages']): boolean {
  if (a.length !== b.length) {
    return false
  }

  for (let i = a.length - 1; i >= 0; i--) {
    if (a[i] !== b[i]) {
      return false
    }
  }

  return true
}

function transcript(state: AssistantState): Transcript {
  const input = state.thread
  const cached = snapshots.get(state)

  if (cached?.input === input) {
    return cached.value
  }

  const { extras, isRunning, messages } = input
  const prev = cached?.value
  const value =
    prev && prev.extras === extras && prev.isRunning === isRunning && sameMessages(prev.messages, messages)
      ? prev
      : { extras, isRunning, messages }

  snapshots.set(state, { input, value })

  return value
}

/** Use the same committed snapshot as MessageById. The underlying runtime can
 * already hold a new assistant id while the UI still owns its placeholder;
 * reading ahead drops that row for a commit and clamps the reader's scroll. */
export function useTranscriptSelector<T>(project: (value: Transcript) => T): T {
  const select = useMemo(() => {
    let last: { input: Transcript; result: T } | undefined

    return (state: AssistantState) => {
      const input = transcript(state)
      if (last?.input !== input) {
        last = { input, result: project(input) }
      }

      return last.result
    }
  }, [project])

  return useAuiState(select)
}
