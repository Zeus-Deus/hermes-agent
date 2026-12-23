import assert from 'node:assert/strict'

import { test } from 'vitest'

import { type LaunchOwnerDeps, registerLaunchOwnerIpc, resolveLaunchOwner } from './launch-owner'

const deps = (over: Partial<LaunchOwnerDeps> = {}): LaunchOwnerDeps => ({
  defaultRoute: () => null,
  globalRemoteActive: () => false,
  primaryProfile: () => 'work',
  profileHasRemoteOverride: () => false,
  ...over
})

test('names the profile a local window boots on, by the same ladder as its first dial', () => {
  assert.deepEqual(resolveLaunchOwner(null, deps()), { profile: 'work' })
  assert.deepEqual(resolveLaunchOwner(null, deps({ defaultRoute: () => ({ connectionId: null, profile: 'home' }) })), {
    profile: 'home'
  })
  // A reload keeps the profile the window itself was on.
  assert.deepEqual(resolveLaunchOwner({ connectionId: 'local', profile: 'side', registryScoped: true } as never, deps()), {
    profile: 'side'
  })
})

test('names nobody when the window may open on another machine', () => {
  assert.equal(resolveLaunchOwner(null, deps({ globalRemoteActive: () => true })), null)
  assert.equal(resolveLaunchOwner(null, deps({ profileHasRemoteOverride: name => name === 'work' })), null)
  assert.equal(
    resolveLaunchOwner(null, deps({ defaultRoute: () => ({ connectionId: 'office', profile: 'work' }) })),
    null
  )
  assert.equal(
    resolveLaunchOwner({ connectionId: 'office', profile: 'work', registryScoped: true } as never, deps()),
    null
  )
})

test('this computer chosen by name stays local while everything else is remote', () => {
  const chosen = deps({ defaultRoute: () => ({ connectionId: 'local', profile: 'work' }), globalRemoteActive: () => true })

  assert.deepEqual(resolveLaunchOwner(null, chosen), { profile: 'work' })
})

test('only the main window is answered, and a failed read answers nobody', () => {
  let ask: (event: { returnValue: unknown; sender: { id: number } }) => void = () => undefined
  let broken = false

  registerLaunchOwnerIpc(
    { on: (_channel, listener) => { ask = listener } },
    id => id === 1,
    () => null,
    deps({
      globalRemoteActive: () => {
        if (broken) {
          throw new Error('unreadable')
        }

        return false
      }
    })
  )

  const answer = (id: number) => {
    const event = { returnValue: undefined as unknown, sender: { id } }
    ask(event)

    return event.returnValue
  }

  assert.deepEqual(answer(1), { profile: 'work' })
  assert.equal(answer(2), null)
  broken = true
  assert.equal(answer(1), null)
})
