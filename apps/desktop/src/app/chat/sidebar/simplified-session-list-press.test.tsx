import { cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { StableNavigateProvider } from '@/app/stable-navigate'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $sessions } from '@/store/session'
import { $sessionTiles, clearAllSessionStates, publishSessionState } from '@/store/session-states'
import { makeCwdSession } from '@/test/session-info'

const read = vi.hoisted(() => vi.fn(async () => ({ messages: [], session_id: 'chat' })))
vi.mock('@/hermes', async original => ({ ...(await original<object>()), getLatestSessionMessages: read }))

import { SimplifiedSessionList } from './simplified-session-list'

const noop = () => {}

function mountRow(row: SessionInfo) {
  $sessions.set([row])

  const { container } = render(
    <MemoryRouter>
      <StableNavigateProvider>
        <RootTooltipProvider>
          <SimplifiedSessionList
            activeSessionId={null}
            ambiguousIds={new Set()}
            onArchiveSession={noop}
            onBranchSession={noop}
            onDeleteSession={noop}
            onResumeSession={noop}
            onUpdate={noop}
            pinnedIds={new Set()}
            sessions={[row]}
          />
        </RootTooltipProvider>
      </StableNavigateProvider>
    </MemoryRouter>
  )

  return container.querySelector<HTMLElement>('.portal-session-row')!
}

const chat = () => makeCwdSession('/www/app', { connection_id: 'local', id: 'chat', profile: 'default', title: 'Chat' })
const press = async (target: HTMLElement, button = 0) => {
  fireEvent.pointerDown(target, { button, pointerType: 'mouse' })
  await Promise.resolve()
}

beforeEach(() => {
  clearAllSessionStates()
  $sessionTiles.set([])
  read.mockClear()
})

afterEach(() => {
  cleanup()
  clearAllSessionStates()
  $sessions.set([])
})

it('reads a chat on the press of its row, before the click', async () => {
  await press(mountRow(chat()))

  expect(read).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledWith('chat', { connectionId: 'local', profile: 'default' }, { handoff: 'seed' })
})

it('reads nothing for a right press, a chat already in hand, or a row without a proven owner', async () => {
  const row = mountRow(chat())
  await press(row, 2)
  publishSessionState('runtime', { ...createClientSessionState(), storedSessionId: 'chat' })
  await press(row)
  cleanup()
  clearAllSessionStates()
  await press(mountRow(makeCwdSession('/www/app', { id: 'untagged', title: 'Untagged' })))

  expect(read).not.toHaveBeenCalled()
})
