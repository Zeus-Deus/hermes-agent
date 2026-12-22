import { type ToolCallMessagePartProps, useAuiState } from '@assistant-ui/react'
import { useRef } from 'react'

import { SET_THEME_TOOL, setThemeCall } from '@/components/assistant-ui/theme-picker/args'
import { connectorCalls, mcpTargets } from '@/lib/connector-tools'
import { keepsWhenWorkFolded } from '@/lib/tool-render-class'

import {
  completedSuccessfully,
  CONNECTION_CARD_KEY,
  isCardTool,
  isSilentTool,
  selectMessageRunning,
  type ToolPart
} from './fallback-model'

// Still a row, not a card: preserve its approval, drawer and focus lifecycle
// as a pending call completes or the next operation arrives.
export const SINGLE_STEP = '\u0001'

// The name the run splitter classifies a part by: connector and MCP calls are cards, and so is set_theme
// reached through the tool_call bridge (a reloaded transcript).
function toolCardName(toolName: string, args: ToolCallMessagePartProps['args']): string {
  if (connectorCalls(toolName, args).length || mcpTargets(toolName, args).length) {
    return CONNECTION_CARD_KEY
  }

  return setThemeCall(toolName, args) ? SET_THEME_TOOL : toolName
}

// Keep only the visibility bit, not the receipt text, in the selector key.
const KEEP_KEY_SUFFIX = '\u0001keep'

export function toolGroupPart(key: string): { keep: boolean; toolName: string } {
  const keep = key.endsWith(KEEP_KEY_SUFFIX)

  return { keep, toolName: keep ? key.slice(0, -KEEP_KEY_SUFFIX.length) : key }
}

interface GroupName {
  /** Drawn as its own card, so it never joins a summary line. */
  card: boolean
  /** The name when every call is grouped alike. */
  key: string
  /** The name when only finished, successful activity may share a summary line. */
  settled: string
}

// Parts are immutable: a call that changes is a new object.
const groupNames = new WeakMap<object, GroupName>()

function groupName(part: ToolPart): GroupName {
  const known = groupNames.get(part)

  if (known) {
    return known
  }

  const toolName = toolCardName(part.toolName, part.args as ToolCallMessagePartProps['args'])
  const card = isCardTool(toolName)
  const key = keepsWhenWorkFolded({ result: part.result, toolName }) ? `${toolName}${KEEP_KEY_SUFFIX}` : toolName
  // Never paint a success summary over a pending operation, warning or failure.
  const single = !card && (isSilentTool(toolName) || !completedSuccessfully(part))
  const name = { card, key, settled: single ? SINGLE_STEP : key }
  groupNames.set(part, name)

  return name
}

/**
 * The names of a tool group's calls, joined: assistant-ui compares selector results with `Object.is`,
 * so a fresh array would re-render the whole group on every text delta. It also re-runs selectors
 * several times per update, so the answer is kept for as long as the parts are the same array.
 */
export function useToolGroupNames(startIndex: number, endIndex: number, groupActivity: boolean): string {
  const last = useRef<null | { names: string; parts: unknown; scope: string }>(null)

  return useAuiState(state => {
    const { parts } = state.message
    const running = groupActivity && selectMessageRunning(state)
    const scope = `${startIndex}:${endIndex}:${groupActivity}:${running}`

    if (last.current?.parts === parts && last.current.scope === scope) {
      return last.current.names
    }

    const names = parts
      .slice(Math.max(0, startIndex), endIndex + 1)
      .map((part, offset) => {
        if (part.type !== 'tool-call') {
          return ''
        }

        const { card, key, settled } = groupName(part as ToolPart)

        // The most recent live call stays visible between results.
        return !groupActivity || card
          ? key
          : running && startIndex + offset === parts.length - 1
            ? SINGLE_STEP
            : settled
      })
      .join('\u0000')

    last.current = { names, parts, scope }

    return names
  })
}
