import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionMessagesResponse } from '@/hermes'
import { $messages, setMessages } from '@/store/session'

import { paintEarlyRead, provisionalTranscriptPaint } from './provisional-transcript'

const ownerA = { connectionId: 'remote-a', profile: 'default' }
const ownerB = { connectionId: 'local', profile: 'default' }

function deferredRead() {
  let resolve!: (page: SessionMessagesResponse | null) => void
  const promise = new Promise<SessionMessagesResponse | null>(done => {
    resolve = done
  })

  return { promise, resolve }
}

const page = {
  messages: [{ content: 'from owner A', role: 'user' }],
  session_id: 's1'
} as unknown as SessionMessagesResponse

// The paint waits for the next frame, so the click's own commit is on screen first.
const frames: FrameRequestCallback[] = []

async function nextFrame() {
  await Promise.resolve()
  frames.splice(0).forEach(run => run(0))
  await new Promise(done => setTimeout(done))
}

beforeEach(() => {
  frames.length = 0
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => frames.push(run))
  vi.stubGlobal('window', globalThis)
})

afterEach(() => {
  vi.unstubAllGlobals()
  setMessages([])
})

describe('paintEarlyRead', () => {
  it('paints the click-time read when the owner did not change', async () => {
    const read = deferredRead()
    const provisional = provisionalTranscriptPaint('s1', () => true)

    paintEarlyRead(provisional, ownerA, { promise: read.promise, scope: ownerA }, 's1')
    read.resolve(page)
    await read.promise
    await Promise.resolve()
    expect($messages.get()).toEqual([])
    await nextFrame()

    expect($messages.get().map(message => message.role)).toEqual(['user'])
  })

  it('drops a click-time read from an owner the resume has since moved off', async () => {
    const read = deferredRead()
    const provisional = provisionalTranscriptPaint('s1', () => true)

    paintEarlyRead(provisional, ownerA, { promise: read.promise, scope: ownerA }, 's1')
    // The resume resolves a different owner before the early read lands.
    provisional.paint(ownerB)
    read.resolve(page)
    await read.promise
    await nextFrame()

    expect($messages.get()).toEqual([])
  })

  it('leaves the paint to the resume once that has taken over before the frame', async () => {
    const read = deferredRead()
    const provisional = provisionalTranscriptPaint('s1', () => true)
    const close = paintEarlyRead(provisional, ownerA, { promise: read.promise, scope: ownerA }, 's1')

    read.resolve(page)
    await read.promise
    await Promise.resolve()
    close()
    await nextFrame()

    expect($messages.get()).toEqual([])
  })
})
