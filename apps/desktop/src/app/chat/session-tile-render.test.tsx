import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'

import { $sessionTiles } from '@/store/session-states'

import { SessionTilePane } from './session-tile'

const paints = vi.hoisted(() => vi.fn())

// Probe the memo boundary the renderer uses, not the large transcript under it.
vi.mock('./index', async () => {
  const { useStore } = await import('@nanostores/react')
  const { memo } = await import('react')
  const { useSessionView } = await import('./session-view')

  return {
    ChatView: memo(function ChatView() {
      const view = useSessionView()
      const runtimeId = useStore(view.$runtimeId)
      paints()

      return <div>{runtimeId}</div>
    })
  }
})

afterEach(() => {
  cleanup()
  $sessionTiles.set([])
  paints.mockClear()
})

it('keeps the chat shell on a parent-only update but refreshes a rebound runtime', () => {
  $sessionTiles.set([{ storedSessionId: 'east', runtimeId: 'east-live' }])
  const client = new QueryClient()
  const tile = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SessionTilePane storedSessionId="east" />
      </MemoryRouter>
    </QueryClientProvider>
  )
  const { rerender } = render(tile())
  expect(screen.getByText('east-live')).toBeTruthy()
  paints.mockClear()
  rerender(tile())
  expect(paints).not.toHaveBeenCalled()

  act(() => $sessionTiles.set([{ storedSessionId: 'east', runtimeId: 'east-rebound' }]))
  expect(screen.getByText('east-rebound')).toBeTruthy()
})
