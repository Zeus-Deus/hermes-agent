import { beforeEach, describe, expect, it, vi } from 'vitest'

import { toChatMessages } from '@/lib/chat-messages'
import type { SessionMessage } from '@/types/hermes'

import {
  createEdgeReader,
  type EdgeRows,
  type EdgeWindow,
  joinEdgeRows,
  readNewerTurns,
  readOlderTurns
} from './history-edges'

const { hermesApi } = vi.hoisted(() => ({ hermesApi: vi.fn() }))

vi.mock('@/api/client', async original => ({ ...(await original<object>()), hermesApi }))

/** Turns of one prompt, `steps` tool calls with their results, and an answer. */
function chat(turns: number, steps: number): SessionMessage[] {
  const rows: Omit<SessionMessage, 'id' | 'timestamp'>[] = []

  for (let turn = 0; turn < turns; turn += 1) {
    rows.push({ role: 'user', content: `prompt ${turn}` })

    for (let step = 0; step < steps; step += 1) {
      const id = `call-${turn}-${step}`
      rows.push({
        role: 'assistant',
        content: '',
        tool_calls: [{ id, type: 'function', function: { name: 'terminal', arguments: '{}' } }]
      })
      rows.push({ role: 'tool', content: `output ${id}`, tool_call_id: id, tool_name: 'terminal' })
    }

    rows.push({ role: 'assistant', content: `answer ${turn}` })
  }

  return rows.map((row, index) => ({ ...row, id: index + 1, timestamp: index + 1 }))
}

const window = (rows: SessionMessage[]): EdgeWindow => ({
  edges: { newer: Number(rows.at(-1)!.id), older: Number(rows[0].id) },
  messages: toChatMessages(rows),
  newerAvailable: true,
  olderAvailable: true,
  rows
})

const beside = (rows: SessionMessage[], size: number) => async (side: 'newer' | 'older', rowId: number) => {
  const at = rows.findIndex(row => row.id === rowId)
  const page = side === 'older' ? rows.slice(Math.max(0, at - size), at) : rows.slice(at + 1, at + 1 + size)

  return {
    edge: Number((side === 'older' ? page[0] : page.at(-1))?.id ?? rowId),
    more: side === 'older' ? at > size : at + 1 + size < rows.length,
    rows: page
  } satisfies EdgeRows
}

beforeEach(() => {
  hermesApi.mockReset()
})

describe('growing a history window from its edges', () => {
  it('reads as if the chat had been loaded at once, wherever pages cut a turn', async () => {
    const rows = chat(5, 4)

    for (const size of [1, 2, 3, 7, 50]) {
      const read = beside(rows, size)
      let page = window(rows.slice(20, 23))

      while (page.newerAvailable) {
        page = joinEdgeRows(page, 'newer', await read('newer', page.edges.newer))
      }

      while (page.olderAvailable) {
        page = joinEdgeRows(page, 'older', await read('older', page.edges.older))
      }

      expect(page.rows).toEqual(rows)
      expect(page.messages).toEqual(toChatMessages(rows))
    }
  })

  it('keeps every message outside the cut turn', async () => {
    const rows = chat(6, 1)
    const page = window(rows.slice(4, 14))
    const grown = joinEdgeRows(page, 'newer', await beside(rows, 5)('newer', page.edges.newer))

    expect(grown.messages.slice(0, 4)).toEqual(page.messages.slice(0, 4))
    expect(grown.messages[0]).toBe(page.messages[0])
  })

  it('reads up to the prompt that opens the turn above, even across several pages', async () => {
    const rows = chat(3, 10)
    const lastPrompt = rows.findLast(row => row.role === 'user')!
    const found = await readOlderTurns(beside(rows, 6), Number(lastPrompt.id))

    expect(found?.rows[0]).toMatchObject({ role: 'user', content: 'prompt 1' })
    expect(found?.rows.at(-1)).toMatchObject({ content: 'answer 1' })
    expect(found).toMatchObject({ edge: found?.rows[0].id, more: true })
    // Too long to read whole: half a turn would show its steps without their question.
    expect(await readOlderTurns(beside(rows, 2), Number(lastPrompt.id))).toBeNull()
  })

  it('reads down past a turn that fills whole pages, and no further', async () => {
    const rows = chat(3, 10)
    const found = await readNewerTurns(beside(rows, 8), Number(rows[0].id))

    expect(found.rows.filter(row => row.role === 'user')).toHaveLength(1)
    expect(found.rows).toEqual(rows.slice(1, 25))
  })
})

describe('reading ahead', () => {
  const answer = (id: number) => ({
    messages: [{ id, role: 'user', content: 'a', timestamp: id }],
    pagination: { first_row_id: id, has_newer: true, has_older: true, last_row_id: id }
  })

  it('serves the step it already asked for once, and asks again after a failure', async () => {
    const reader = createEdgeReader()
    hermesApi.mockResolvedValueOnce(answer(11))
    void reader.step('s', null, 'newer', 10)
    expect(await reader.step('s', null, 'newer', 10)).toMatchObject({ edge: 11, more: true })
    expect(hermesApi).toHaveBeenCalledTimes(1)

    hermesApi.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(answer(12))
    await expect(reader.step('s', null, 'newer', 11)).rejects.toThrow('offline')
    expect(await reader.step('s', null, 'newer', 11)).toMatchObject({ edge: 12 })
  })
})
