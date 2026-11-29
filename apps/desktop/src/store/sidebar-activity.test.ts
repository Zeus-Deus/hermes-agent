// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createClientSessionState } from '@/lib/chat-runtime'
import { makeSessionInfo } from '@/test/session-info'

import { $backgroundStatusBySession, reconcileBackgroundProcesses, resetSessionBackground } from './composer-status'
import { $liveWorkRoster, setLiveWorkRosterSource } from './live-work-roster'
import { $activeSessionId, $sessions } from './session'
import { $sessionDotStateById } from './session-dot-state'
import {
  $sessionStates,
  $sessionTiles,
  clearAllSessionStates,
  closeSessionTile,
  publishSessionState
} from './session-states'
import { $sidebarActivityById } from './sidebar-activity'
import { $subagentsBySession } from './subagents'
import { $todosBySession } from './todos'

const watching = {
  type: 'tool-call' as const,
  toolName: 'terminal',
  toolCallId: 'watch',
  args: { command: 'gh pr checks --watch', context: 'Watching CI' }
}

function runningState(storedId = 'stored') {
  return {
    ...createClientSessionState(storedId),
    busy: true,
    turnLive: true,
    messages: [{ id: 'reply', role: 'assistant' as const, pending: true, parts: [watching] }]
  }
}

beforeEach(() => {
  clearAllSessionStates()
  $activeSessionId.set(null)
  $sessionTiles.set([])
  $sessions.set([])
  $backgroundStatusBySession.set({})
  $subagentsBySession.set({})
  $todosBySession.set({})
})
afterEach(() => {
  vi.useRealTimers()
  $liveWorkRoster.set({})
  clearAllSessionStates()
  $sessionTiles.set([])
  $backgroundStatusBySession.set({})
  // Only cancels the finished rows' self-clear timers: with the rows already
  // gone it marks nothing dismissed for the next test.
  resetSessionBackground('runtime')
  $subagentsBySession.set({})
  $todosBySession.set({})
  $sessions.set([])
})

describe('sidebar activity', () => {
  it('does not project active tools as monitoring', () => {
    publishSessionState('runtime', runningState())
    expect($sidebarActivityById.get().stored).toBeUndefined()
  })

  it('does not mistake an old unresolved tool for current work', () => {
    publishSessionState('runtime', { ...runningState(), busy: false, turnLive: false })
    expect($sidebarActivityById.get().stored).toBeUndefined()
    publishSessionState('runtime', {
      ...runningState(),
      messages: [
        { id: 'old', role: 'assistant', parts: [watching] },
        { id: 'new-request', role: 'user', parts: [{ type: 'text', text: 'Next task' }] }
      ]
    })
    expect($sidebarActivityById.get().stored).toBeUndefined()
  })

  it('retires a completed tool immediately, including an empty result', () => {
    publishSessionState('runtime', {
      ...runningState(),
      messages: [{ id: 'reply', role: 'assistant', pending: true, parts: [{ ...watching, result: '' }] }]
    })
    expect($sidebarActivityById.get().stored).toBeUndefined()
  })

  it('does not keep an interrupted tool alive from its pending part', () => {
    publishSessionState('runtime', { ...runningState(), interrupted: true })
    expect($sidebarActivityById.get().stored).toBeUndefined()
  })

  it('does not treat active delegation or leftover todos as monitoring', () => {
    publishSessionState('runtime', createClientSessionState('stored'))

    const child = {
      id: 'child',
      parentId: null,
      goal: 'Watching CI',
      status: 'running' as const,
      taskCount: 1,
      taskIndex: 0,
      startedAt: 1,
      updatedAt: 1,
      filesRead: [],
      filesWritten: [],
      stream: []
    }

    $subagentsBySession.set({ runtime: [child] })
    $sessionTiles.set([{ storedSessionId: 'stored', runtimeId: 'runtime' }])
    closeSessionTile('stored')
    expect($sidebarActivityById.get().stored).toBeUndefined()
    $subagentsBySession.set({ runtime: [{ ...child, status: 'completed' }] })
    $todosBySession.set({ runtime: [{ id: 'todo', content: 'Watch CI', status: 'in_progress' }] })
    expect($sidebarActivityById.get().stored).toBeUndefined()
  })

  it('keeps real background work after the turn settles and drops it on exit', () => {
    const process = {
      type: 'background' as const,
      state: 'running' as const,
      title: 'Watching CI',
      id: 'proc',
      awaitingNotification: true
    }

    publishSessionState('runtime', createClientSessionState('stored'))
    $backgroundStatusBySession.set({ runtime: [process] })
    $sessionTiles.set([{ storedSessionId: 'stored', runtimeId: 'runtime' }])
    closeSessionTile('stored')
    expect($sessionStates.get().runtime?.messages).toEqual([])
    expect($sidebarActivityById.get().stored).toBe(process)
    $backgroundStatusBySession.set({ runtime: [{ ...process, state: 'done' }] })
    expect($sidebarActivityById.get().stored).toBeUndefined()
    $backgroundStatusBySession.set({ runtime: [{ ...process, state: 'failed' }] })
    expect($sidebarActivityById.get().stored).toBeUndefined()
  })

  it('suppresses monitoring while the parent is working', () => {
    publishSessionState('runtime', runningState())
    $backgroundStatusBySession.set({
      runtime: [
        { type: 'background', state: 'running', title: 'Watching checks', id: 'proc', awaitingNotification: true }
      ]
    })
    expect($sidebarActivityById.get().stored).toBeUndefined()
  })

  it('resolves compression aliases and draft runtime ids', () => {
    $sessions.set([makeSessionInfo({ id: 'tip', _lineage_root_id: 'stored' })])

    const process = {
      type: 'background' as const,
      state: 'running' as const,
      title: 'Watching checks',
      id: 'proc',
      awaitingNotification: true
    }

    publishSessionState('runtime', createClientSessionState('stored'))
    $backgroundStatusBySession.set({ runtime: [process], draft: [process] })
    expect($sidebarActivityById.get().tip).toBe(process)
    publishSessionState('draft', { ...createClientSessionState(), storedSessionId: null })
    expect($sidebarActivityById.get().draft).toBe(process)
  })

  it('keeps the map reference stable across prose deltas and unrelated idle writes', () => {
    const idle = { ...runningState(), busy: false, turnLive: false }
    publishSessionState('runtime', idle)
    $backgroundStatusBySession.set({
      runtime: [
        { type: 'background', state: 'running', title: 'Watching checks', id: 'proc', awaitingNotification: true }
      ]
    })
    const previous = $sidebarActivityById.get()
    publishSessionState('other', createClientSessionState('other-stored'))
    expect($sidebarActivityById.get()).toBe(previous)
    publishSessionState('runtime', {
      ...idle,
      messages: [
        { id: 'reply', role: 'assistant', pending: true, parts: [watching, { type: 'text', text: 'Progress' }] }
      ]
    })
    expect($sidebarActivityById.get()).toBe(previous)
  })

  // What the registry already reports per process decides it: armed to notify
  // on exit, or watching for a pattern it has not seen yet.
  it('reads awaited work from the process.list notification fields', () => {
    publishSessionState('runtime', createClientSessionState('stored'))
    const proc = { command: 'gh pr checks --watch', session_id: 'proc', status: 'running' }

    reconcileBackgroundProcesses('runtime', [proc])
    expect($sidebarActivityById.get().stored).toBeUndefined()
    // A silent server still lights the row exactly as before; it is just not monitoring.
    expect($sessionDotStateById.get().stored).toBe('background')

    reconcileBackgroundProcesses('runtime', [{ ...proc, notify_on_complete: true }])
    expect($sidebarActivityById.get().stored?.id).toBe('proc')

    reconcileBackgroundProcesses('runtime', [{ ...proc, watch_hit: false, watch_patterns: ['ready'] }])
    expect($sidebarActivityById.get().stored?.id).toBe('proc')

    // The pattern matched: the agent was told, what remains is a leftover server.
    reconcileBackgroundProcesses('runtime', [{ ...proc, watch_hit: true, watch_patterns: ['ready'] }])
    expect($sidebarActivityById.get().stored).toBeUndefined()
    expect($sessionDotStateById.get().stored).toBe('background')

    reconcileBackgroundProcesses('runtime', [{ ...proc, exit_code: 0, notify_on_complete: true, status: 'exited' }])
    expect($sidebarActivityById.get().stored).toBeUndefined()
    expect($sessionDotStateById.get().stored).not.toBe('background')
  })

  it('leaves a row the roster alone lights unmarked: a bare count cannot tell a watcher from a server', () => {
    $sessions.set([makeSessionInfo({ id: 'off-screen', message_count: 2 })])
    setLiveWorkRosterSource('primary', [{ background: 1, session_id: 'off-screen', subagents: 0 }])

    expect($sessionDotStateById.get()['off-screen']).toBe('background')
    expect($sidebarActivityById.get()['off-screen']).toBeUndefined()
  })

  it('drops the cue when a newer roster read finds the watched process gone', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    publishSessionState('runtime', createClientSessionState('stored'))
    reconcileBackgroundProcesses('runtime', [
      { command: 'sleep 90', notify_on_complete: true, session_id: 'proc', status: 'running' }
    ])
    expect($sidebarActivityById.get().stored?.id).toBe('proc')

    setLiveWorkRosterSource('primary', [], 2_000, ['stored'])
    expect($sidebarActivityById.get().stored).toBeUndefined()
  })

  it('keeps the cue next to a silent server and across roster reads that count both', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    publishSessionState('runtime', createClientSessionState('stored'))
    reconcileBackgroundProcesses('runtime', [
      { command: 'npm run dev', session_id: 'server', status: 'running' },
      { command: 'gh pr checks --watch', notify_on_complete: true, session_id: 'watch', status: 'running' }
    ])

    for (const at of [2_000, 12_000]) {
      setLiveWorkRosterSource('primary', [{ background: 2, session_id: 'stored', subagents: 0 }], at, ['stored'])
      expect($sessionDotStateById.get().stored).toBe('background')
      expect($sidebarActivityById.get().stored?.id).toBe('watch')
    }

    // The watcher reports and exits; the server keeps the row lit, unmarked.
    vi.setSystemTime(13_000)
    reconcileBackgroundProcesses('runtime', [
      { command: 'npm run dev', session_id: 'server', status: 'running' },
      { command: 'gh pr checks --watch', exit_code: 0, notify_on_complete: true, session_id: 'watch', status: 'exited' }
    ])
    setLiveWorkRosterSource('primary', [{ background: 1, session_id: 'stored', subagents: 0 }], 22_000, ['stored'])
    expect($sessionDotStateById.get().stored).toBe('background')
    expect($sidebarActivityById.get().stored).toBeUndefined()
  })
})
