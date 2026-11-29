// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { en } from '@/i18n/en'
import { createClientSessionState } from '@/lib/chat-runtime'
import type { ComposerAttachment } from '@/store/composer'
import { $activeGatewayProfile } from '@/store/profile'
import { $connection, $sessions } from '@/store/session'
import { $sessionStates } from '@/store/session-states'

import { type SlashCommandOptions, useSlashCommand } from './slash'
import type { GatewayRequest } from './utils'

// What the dispatcher hands to the sequence runner; the runner itself is covered by the
// sequencing tests in index.test.tsx.
const sequences = vi.hoisted(() => [] as { rawCommand: string; remainingSequence?: string[] }[])

vi.mock('./slash-sequence', () => ({
  runSlashSequence: async (env: { rawCommand: string; remainingSequence?: string[] }) => {
    sequences.push({ rawCommand: env.rawCommand, remainingSequence: env.remainingSequence })

    return true
  }
}))

const IMAGE = { id: 'img-1', kind: 'image', label: 'shot.png', path: '/tmp/shot.png' } as ComposerAttachment

function mount() {
  const requestGateway = vi.fn(async () => ({})) as unknown as GatewayRequest

  const { result } = renderHook(() =>
    useSlashCommand({
      activeSessionIdRef: { current: 'runtime-a' },
      selectedStoredSessionIdRef: { current: 'stored-a' },
      busyRef: { current: false },
      copy: en.desktop,
      createBackendSessionForSend: (async () => null) as never,
      getRoutedStoredSessionId: () => 'stored-a',
      getRuntimeIdForStoredSession: () => 'runtime-a',
      requestGateway,
      resumeStoredSession: vi.fn(),
      updateSessionState: vi.fn((_sid, updater) => updater(createClientSessionState())),
      submitPromptText: vi.fn(async () => true),
      syncAttachmentsForSubmit: vi.fn() as never,
      appendSessionTextMessage: vi.fn(),
      branchCurrentSession: async () => true,
      handleSkinCommand: () => '',
      handoffSession: async () => ({ ok: true }),
      openMemoryGraph: vi.fn(),
      refreshSessions: async () => undefined,
      startFreshSessionDraft: vi.fn()
    })
  )

  return async (command: string, options: SlashCommandOptions = {}) => {
    await act(async () => {
      await result.current(command, options)
    })
  }
}

beforeEach(() => {
  sequences.length = 0
  $sessions.set([])
  $connection.set(null)
  $activeGatewayProfile.set('default')
  $sessionStates.set({ 'runtime-a': { ...createClientSessionState(), storedSessionId: 'stored-a' } })
})

afterEach(() => {
  cleanup()
  $sessionStates.set({})
})

it('keeps a line that carries files as one command, so no later command takes the same files', async () => {
  const run = mount()

  await run('/retry /goal ship it', { attachments: [IMAGE], onAttachmentsUnconsumed: vi.fn() })

  expect(sequences).toEqual([{ rawCommand: '/retry /goal ship it', remainingSequence: ['/retry /goal ship it'] }])
})

it('hands a line without files to the sequence splitter', async () => {
  const run = mount()

  await run('/retry /goal ship it')

  expect(sequences).toEqual([{ rawCommand: '/retry /goal ship it', remainingSequence: undefined }])
})
