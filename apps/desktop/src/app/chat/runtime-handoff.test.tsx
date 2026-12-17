import { act, cleanup, render, waitFor } from '@testing-library/react'
import { atom } from 'nanostores'
import { Profiler } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { stubThreadEnvironment, stubThreadViewportSize } from '@/components/assistant-ui/test-utils'
import { Thread } from '@/components/assistant-ui/thread'
import { PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import type { ChatMessage } from '@/lib/chat-messages'

import { PRIMARY_SESSION_VIEW, SessionViewProvider } from './session-view'

import { ChatRuntimeBoundary } from '.'

stubThreadEnvironment()
stubThreadViewportSize()
afterEach(cleanup)

const prompt = (id: string): ChatMessage => ({ id, role: 'user', parts: [{ type: 'text', text: id }] })

it.each(['warm', 'bound', 'draft', 'covered', 'empty'])(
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
              <Thread sessionId={runtimeId.get()} sessionKey={key} />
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
      storedId.set(warm ? 'b' : null)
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
