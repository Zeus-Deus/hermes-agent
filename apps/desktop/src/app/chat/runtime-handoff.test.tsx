import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { atom } from 'nanostores'
import { Profiler } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'

import { stubThreadEnvironment, stubThreadViewportSize } from '@/components/assistant-ui/test-utils'
import { Thread } from '@/components/assistant-ui/thread'
import { PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import type { ChatMessage } from '@/lib/chat-messages'
import { $newChatRoute } from '@/store/profile'

import { PRIMARY_SESSION_VIEW, SessionViewProvider } from './session-view'

import { ChatRuntimeBoundary } from '.'

stubThreadEnvironment()
stubThreadViewportSize()
afterEach(cleanup)

const prompt = (id: string): ChatMessage => ({ id, role: 'user', parts: [{ type: 'text', text: id }] })

const handoffs = ['covered warm chat', 'visible first send', 'pinned agent']

it.each(handoffs)('retains the prompt when binding a %s', async scenario => {
  const warm = scenario === 'covered warm chat'
  const pinned = scenario === 'pinned agent' ? { connectionId: 'remote', profile: 'review' } : undefined
  if (pinned) {
    const previous = $newChatRoute.get()
    onTestFinished(() => $newChatRoute.set(previous))
    $newChatRoute.set(pinned)
  }
  const $runtimeId = atom<string | null>(null)
  const $storedId = atom<string | null>(warm ? 'warm' : null)
  const view = {
    ...PRIMARY_SESSION_VIEW,
    $messages: atom([prompt('user-submission')]),
    $runtimeId,
    $storedId
  }
  const surface = (visible: boolean) => (
    <PaneVisibleContext value={visible}>
      <SessionViewProvider value={view}>
        <ChatRuntimeBoundary
          busy={false}
          onCancel={vi.fn()}
          onEdit={vi.fn()}
          onReload={vi.fn()}
          onThreadMessagesChange={vi.fn()}
          routeOwner={$storedId.get() ? pinned : undefined}
          suppressMessages={false}
        >
          <Thread sessionId={$runtimeId.get()} sessionKey={$storedId.get() ?? 'new'} />
        </ChatRuntimeBoundary>
      </SessionViewProvider>
    </PaneVisibleContext>
  )
  const { rerender } = render(surface(true))
  const row = await screen.findByText('user-submission')
  rerender(surface(!warm))
  expect(row.isConnected).toBe(true)
  await act(async () => {
    $runtimeId.set('bound')
    $storedId.set(warm ? 'warm' : 'created')
    rerender(surface(!warm))
  })
  expect(row.isConnected).toBe(true)
  rerender(surface(true))
  expect(screen.getByText('user-submission')).toBe(row)
})

it('preserves a dirty inline edit when compression rotates the stored id on the same runtime', async () => {
  const $storedId = atom<string | null>('root')
  const view = {
    ...PRIMARY_SESSION_VIEW,
    $messages: atom([prompt('original')]),
    $runtimeId: atom<string | null>('runtime'),
    $storedId
  }
  const onEdit = vi.fn(async () => {})
  const surface = () => (
    <SessionViewProvider value={view}>
      <ChatRuntimeBoundary
        busy={false}
        onCancel={vi.fn()}
        onEdit={onEdit}
        onReload={vi.fn()}
        onThreadMessagesChange={vi.fn()}
        suppressMessages={false}
      >
        <Thread sessionId="runtime" sessionKey={$storedId.get()} />
      </ChatRuntimeBoundary>
    </SessionViewProvider>
  )
  const { rerender } = render(surface())
  fireEvent.click(await screen.findByRole('button', { name: 'Edit message' }))
  const editor = await screen.findByRole('textbox', { name: 'Edit message' })
  editor.textContent = 'unsent change'
  fireEvent.input(editor)
  await act(async () => {
    $storedId.set('continuation')
    rerender(surface())
  })
  const current = screen.getByRole('textbox', { name: 'Edit message' })
  current.tabIndex = 0
  await act(async () => {
    current.focus()
    current.blur()
    await new Promise(resolve => window.setTimeout(resolve, 120))
  })
  expect(current.isConnected).toBe(true)
  fireEvent.keyDown(current, { key: 'Enter' })
  await waitFor(() =>
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ content: [{ text: 'unsent change', type: 'text' }] }))
  )
})

it.each(['warm', 'bound', 'draft', 'covered', 'empty', 'remote'])(
  'never lays out the old conversation under a %s destination',
  async destination => {
    const messages = atom([prompt('outgoing-prompt')])
    const storedId = atom<string | null>('a')
    const runtimeId = atom<string | null>('runtime-a')
    const view = { ...PRIMARY_SESSION_VIEW, $messages: messages, $runtimeId: runtimeId, $storedId: storedId }
    const commits: string[] = []
    const emptyHosts: string[] = []
    const staleTicks: string[] = []
    const root = globalThis.document.createElement('div')
    globalThis.document.body.append(root)
    const surface = (key: string, visible = true) => (
      <PaneVisibleContext value={visible}>
        <SessionViewProvider value={view}>
          <ChatRuntimeBoundary
            busy={false}
            onCancel={vi.fn()}
            onEdit={vi.fn()}
            onReload={vi.fn()}
            onThreadMessagesChange={vi.fn()}
            routeOwner={{
              connectionId: destination === 'remote' && key === 'b' ? 'remote' : 'local',
              profile: 'default'
            }}
            suppressMessages={false}
          >
            <Profiler
              id={key}
              onRender={id => {
                if (visible && id !== 'a') {
                  commits.push(root.querySelector('[data-slot="aui_thread-viewport"]')?.textContent ?? '')
                  if (root.querySelector('[data-chat-empty-host]')) {
                    emptyHosts.push(id)
                  }
                  if (root.querySelector('[data-timeline-id="outgoing-prompt"]')) {
                    staleTicks.push(id)
                  }
                }
              }}
            >
              <Thread sessionId={runtimeId.get()} sessionKey={destination === 'remote' ? 'a' : key} />
            </Profiler>
          </ChatRuntimeBoundary>
        </SessionViewProvider>
      </PaneVisibleContext>
    )
    const { rerender } = render(surface('a'), { container: root })
    await waitFor(() => expect(root.textContent).toContain('outgoing-prompt'))

    // Selection and the proven warm transcript publish in the same click. The
    // runtime adapter delivers its rows in an effect, one commit behind the URL.
    const warm = destination !== 'draft'
    const covered = destination === 'covered'
    if (covered) {
      rerender(surface('a', false))
    }
    await act(async () => {
      runtimeId.set(destination === 'bound' || destination === 'empty' ? 'runtime-b' : null)
      storedId.set(destination === 'remote' ? 'a' : warm ? 'b' : null)
      messages.set(warm && destination !== 'empty' ? [prompt('incoming-prompt')] : [])
      rerender(surface(warm ? 'b' : 'new', !covered))
    })
    if (covered) {
      rerender(surface('b'))
    }

    expect(commits.length).toBeGreaterThan(0)
    expect(commits.filter(text => text.includes('outgoing-prompt'))).toEqual([])
    expect(staleTicks).toEqual([])
    if (destination === 'empty') {
      await waitFor(() => expect(root.querySelector('[data-chat-empty-host]')).not.toBeNull())
    } else if (warm) {
      await waitFor(() => expect(root.textContent).toContain('incoming-prompt'))
      expect(root.querySelector('[data-timeline-id="incoming-prompt"]')).not.toBeNull()
      expect(emptyHosts).toEqual([])
    } else {
      expect(root.textContent).not.toContain('outgoing-prompt')
    }
  }
)
