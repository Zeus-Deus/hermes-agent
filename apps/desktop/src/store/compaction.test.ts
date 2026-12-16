import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { $compactingSessions, sessionCompacting, sessionCompactionStartedAt, setSessionCompacting } from './compaction'

const T0 = new Date('2026-01-01T00:00:00.000Z').getTime()

describe('compaction store', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
    $compactingSessions.set({})
  })

  afterEach(() => {
    setSessionCompacting('session-a', false)
    setSessionCompacting('session-b', false)
    setSessionCompacting('toString', false)
    $compactingSessions.set({})
    vi.useRealTimers()
  })

  it('tracks session ids that collide with object prototype keys', () => {
    expect(sessionCompacting('toString').get()).toBe(false)
    expect(sessionCompactionStartedAt('toString').get()).toBeUndefined()

    setSessionCompacting('toString', true)

    expect(Object.hasOwn($compactingSessions.get(), 'toString')).toBe(true)
    expect(sessionCompacting('toString').get()).toBe(true)
    expect(sessionCompactionStartedAt('toString').get()).toBe(T0)
  })

  it('scopes the view to the session asked for, not whichever is active', () => {
    setSessionCompacting('session-a', true)

    expect(sessionCompacting('session-a').get()).toBe(true)
    expect(sessionCompacting('session-b').get()).toBe(false)
    expect(sessionCompactionStartedAt('session-b').get()).toBeUndefined()
  })

  it('clears a session without disturbing the others', () => {
    setSessionCompacting('session-a', true)
    vi.advanceTimersByTime(1_000)
    setSessionCompacting('session-b', true)

    setSessionCompacting('session-a', false)

    expect($compactingSessions.get()).toEqual({ 'session-b': true })
    expect(sessionCompactionStartedAt('session-a').get()).toBeUndefined()
    expect(sessionCompactionStartedAt('session-b').get()).toBe(T0 + 1_000)
  })

  it('keeps the first start while one compaction is still in flight', () => {
    setSessionCompacting('session-a', true)
    vi.advanceTimersByTime(60_000)
    // The gateway repeats the `compacting` frame mid-phase (the heartbeat).
    setSessionCompacting('session-a', true)

    expect(sessionCompactionStartedAt('session-a').get()).toBe(T0)
  })

  it('starts a fresh clock for the next compaction in the same turn', () => {
    setSessionCompacting('session-a', true)
    setSessionCompacting('session-a', false)
    vi.advanceTimersByTime(8_000)
    setSessionCompacting('session-a', true)

    expect(sessionCompactionStartedAt('session-a').get()).toBe(T0 + 8_000)
  })
})
