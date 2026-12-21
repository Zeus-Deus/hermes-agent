import { completedSuccessfully, type ToolPart } from './fallback-model'

/** An approval can stand in for the pending command and successful activity,
 * never for an earlier failure. The bubble and its child runs must agree. */
export const isApprovalActivity = (tool: ToolPart): boolean =>
  (tool.toolName === 'terminal' || tool.toolName === 'execute_code') &&
  ((tool.result === undefined && tool.completedAt === undefined && !tool.isError) || completedSuccessfully(tool))

export function isCurrentTurnMessage(messages: readonly { id: string; role: string }[], messageId: string): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]

    if (message.id === messageId) {
      return message.role === 'assistant'
    }

    if (message.role === 'user') {
      return false
    }
  }

  return false
}
