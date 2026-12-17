import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { atom } from 'nanostores'
import { useState } from 'react'
import { Link, MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { assistantTextPart, type ChatMessage } from '@/lib/chat-messages'
import { $gatewaySwapTarget } from '@/store/profile'
import {
  $activeSessionId,
  $awaitingResponse,
  $busy,
  $currentCwd,
  $currentModel,
  $currentProvider,
  $freshDraftKey,
  $freshDraftReady,
  $gatewayState,
  $introSeed,
  $messages,
  $selectedStoredSessionId,
  $sessions
} from '@/store/session'

import { PRIMARY_SESSION_VIEW, SessionViewProvider } from './session-view'

const threadRenderCount = vi.hoisted(() => ({ current: 0 }))
const composerPaint = vi.hoisted(() => vi.fn())
const dropZoneRender = vi.hoisted(() => vi.fn())

vi.mock('@/components/assistant-ui/thread', async () => {
  const React = await import('react')

  return {
    Thread: () => {
      threadRenderCount.current += 1

      return React.createElement('div', { 'data-testid': 'thread' })
    }
  }
})

vi.mock('@/components/Backdrop', async () => {
  const React = await import('react')

  return { Backdrop: () => React.createElement('div', { 'data-testid': 'backdrop' }) }
})

vi.mock('@/components/prompt-overlays', () => ({ PromptOverlays: () => null }))
vi.mock('@/components/chat/vibe-hearts', () => ({ COMPOSER_HEART_CONFIG: {}, HeartField: () => null }))
vi.mock('@/lib/model-options', () => ({
  currentModelCapabilities: () => undefined,
  modelOptionsQueryKey: (...parts: unknown[]) => ['model-options', ...parts],
  requestModelOptions: vi.fn(async () => ({ models: [] }))
}))
vi.mock('./chat-drop-overlay', () => ({ ChatDropOverlay: () => null }))
vi.mock('./chat-switch-indicator', () => ({ ChatSwitchIndicator: () => null }))
vi.mock('./composer', () => ({
  ChatBar: ({ busy, queueSessionKey }: { busy: boolean; queueSessionKey: string }) => {
    composerPaint(queueSessionKey, busy)

    return null
  },
  ChatBarFallback: () => null
}))
vi.mock('./hooks/use-file-drop-zone', () => ({
  useFileDropZone: () => {
    dropZoneRender()

    return { dragKind: null, dropHandlers: {} }
  }
}))
vi.mock('./sidebar/session-actions-menu', async () => {
  const React = await import('react')

  return {
    SessionActionsMenu: ({ children }: { children: React.ReactNode }) =>
      React.createElement('div', { 'data-testid': 'session-actions-menu' }, children)
  }
})

const { ChatView } = await import('./index')

function assistantMessage(id: string, text: string): ChatMessage {
  return {
    id,
    parts: [assistantTextPart(text)],
    role: 'assistant'
  }
}

describe('ChatView render isolation', () => {
  beforeEach(() => {
    threadRenderCount.current = 0
    composerPaint.mockClear()
    $activeSessionId.set('runtime-1')
    $awaitingResponse.set(false)
    $busy.set(false)
    $currentCwd.set('/work')
    $currentModel.set('test-model')
    $currentProvider.set('test-provider')
    $freshDraftReady.set(false)
    $gatewayState.set('closed')
    $messages.set([assistantMessage('assistant-1', 'Stable historical answer')])
    $selectedStoredSessionId.set('stored-1')
    $sessions.set([{ id: 'stored-1', message_count: 1, title: 'Stable chat' } as never])
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    $activeSessionId.set(null)
    $awaitingResponse.set(false)
    $busy.set(false)
    $currentCwd.set('')
    $currentModel.set('')
    $currentProvider.set('')
    $freshDraftReady.set(false)
    $gatewayState.set('idle')
    $messages.set([])
    $selectedStoredSessionId.set(null)
    $sessions.set([])
  })

  function chatProps() {
    return {
      gateway: null,
      onAddContextRef: vi.fn(),
      onAddUrl: vi.fn(),
      onAttachDroppedItems: vi.fn(),
      onAttachImageBlob: vi.fn(),
      onBranchInNewChat: vi.fn(),
      onCancel: vi.fn(),
      onDeleteSelectedSession: vi.fn(),
      onEdit: vi.fn(),
      onPasteClipboardImage: vi.fn(),
      onPickFiles: vi.fn(),
      onPickFolders: vi.fn(),
      onPickImages: vi.fn(),
      onReload: vi.fn(),
      onRemoveAttachment: vi.fn(),
      onRetryResume: vi.fn(),
      onSteer: vi.fn(),
      onSubmit: vi.fn(),
      onThreadMessagesChange: vi.fn(),
      onToggleSelectedPin: vi.fn(),
      onTranscribeAudio: vi.fn()
    }
  }

  it('does not repaint a tile when the main route changes or the main draft is replaced', async () => {
    const tile = { ...PRIMARY_SESSION_VIEW, kind: 'tile' as const, $busy: atom(false) }
    const oldKey = $freshDraftKey.get()
    const oldSeed = $introSeed.get()
    const oldSwap = $gatewaySwapTarget.get()
    const { unmount } = render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/other']}>
          <Link to="/">New chat</Link>
          <SessionViewProvider value={tile}>
            <ChatView {...chatProps()} />
          </SessionViewProvider>
        </MemoryRouter>
      </QueryClientProvider>
    )

    try {
      expect(threadRenderCount.current).toBe(1)
      expect(composerPaint).toHaveBeenCalledWith('stored-1', false)
      composerPaint.mockClear()
      expect(dropZoneRender).toHaveBeenCalled()
      dropZoneRender.mockClear()
      await act(async () => {
        fireEvent.click(screen.getByRole('link'))
      })
      expect(dropZoneRender).not.toHaveBeenCalled()
      act(() => {
        $freshDraftKey.set('new-main-draft')
        $freshDraftReady.set(true)
        $introSeed.set(oldSeed + 1)
      })
      act(() => $gatewaySwapTarget.set('another-profile'))
      expect(threadRenderCount.current).toBe(1)
      expect(composerPaint).not.toHaveBeenCalled()

      // The tile's own run still updates the shell in this same mounted tree.
      act(() => tile.$busy.set(true))
      expect(composerPaint).toHaveBeenCalledWith('stored-1', true)
    } finally {
      unmount()
      $freshDraftKey.set(oldKey)
      $introSeed.set(oldSeed)
      $gatewaySwapTarget.set(oldSwap)
    }
  })

  it('does not re-render chat history when an unrelated parent idle tick updates', () => {
    const props = chatProps()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } }
    })

    function ParentTickHarness() {
      const [tick, setTick] = useState(0)

      return (
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/stored-1']}>
            <button onClick={() => setTick(value => value + 1)} type="button">
              parent tick {tick}
            </button>
            <ChatView {...props} />
          </MemoryRouter>
        </QueryClientProvider>
      )
    }

    render(<ParentTickHarness />)

    expect(screen.getByTestId('thread')).toBeTruthy()
    expect(threadRenderCount.current).toBe(1)

    fireEvent.click(screen.getByRole('button', { name: /parent tick/i }))

    // memo(ChatView) with stable props must absorb the parent's idle tick —
    // the transcript (Thread) must not re-render. This is PR #38470's contract.
    expect(threadRenderCount.current).toBe(1)
  })
})
