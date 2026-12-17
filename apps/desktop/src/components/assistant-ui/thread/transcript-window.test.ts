import { describe, expect, it } from 'vitest'

import { matchesTranscriptOwner, resolveShowEarlierAction } from './transcript-window'

it('only adopts the exact first submission from a draft in the same scope', () => {
  const draft = {
    connectionId: 'local',
    firstSend: 'user-submit-a',
    profile: 'default',
    runtimeId: null,
    storedId: null,
    suppressed: false
  }
  const bound = { ...draft, runtimeId: 'runtime', storedId: 'stored' }

  expect(matchesTranscriptOwner(bound, draft)).toBe(true)
  expect(matchesTranscriptOwner(bound, { ...draft, firstSend: 'user-submit-b' })).toBe(false)
  expect(matchesTranscriptOwner(bound, { ...draft, profile: 'other' })).toBe(false)
  expect(matchesTranscriptOwner(bound, { ...draft, connectionId: 'remote' })).toBe(false)
  expect(matchesTranscriptOwner(bound, { ...draft, storedId: 'other' })).toBe(false)
  expect(matchesTranscriptOwner(draft, bound)).toBe(false)
})

describe('resolveShowEarlierAction', () => {
  it('spends the already-materialized DOM page first', () => {
    expect(resolveShowEarlierAction(3, true)).toBe('dom')
    expect(resolveShowEarlierAction(3, false)).toBe('dom')
  })

  it('expands the store window once the DOM page is exhausted', () => {
    expect(resolveShowEarlierAction(0, true)).toBe('window')
  })

  it('is a no-op when neither DOM nor store has older content', () => {
    expect(resolveShowEarlierAction(0, false)).toBe(null)
  })
})
