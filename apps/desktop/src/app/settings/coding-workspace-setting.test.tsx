import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { $codingWorkspacePrefs, codingWorkspacePrefsFor } from '@/store/coding-workspaces'
import { $activeGatewayProfile } from '@/store/profile'
import { $settingsScopeOverride } from '@/store/settings-scope'

import { CodingWorkspaceSetting } from './coding-workspace-setting'

vi.mock('@/i18n', async () => {
  const { en } = await import('@/i18n/en')

  return { translateNow: (key: string) => key, useI18n: () => ({ t: en }) }
})

vi.mock('@/lib/haptics', () => ({ triggerHaptic: vi.fn() }))

const PREFS_KEY = 'hermes.desktop.codingWorkspace.v1'

describe('coding workspace setting', () => {
  afterEach(() => {
    cleanup()
    $codingWorkspacePrefs.set({})
    $settingsScopeOverride.set(null)
    $activeGatewayProfile.set('default')
    window.localStorage.clear()
  })

  it('turns the pickers on for the profile being edited, on this device only', () => {
    $settingsScopeOverride.set('coder')
    render(<CodingWorkspaceSetting />)

    const toggle = screen.getByRole('switch', { name: 'Show coding controls' })

    expect(toggle.getAttribute('aria-checked')).toBe('false')
    // The default checkout is a detail of the pickers: hidden while they are off.
    expect(screen.queryByRole('button', { name: 'Current checkout' })).toBeNull()

    fireEvent.click(toggle)

    expect(codingWorkspacePrefsFor('coder')).toEqual({ showControls: true, defaultCheckout: 'worktree' })
    expect(codingWorkspacePrefsFor('default').showControls).toBe(false)
    expect(JSON.parse(window.localStorage.getItem(PREFS_KEY)!)).toEqual({ coder: { showControls: true } })
    expect(screen.getByRole('button', { name: 'New worktree' }).getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: 'Current checkout' }))

    expect(codingWorkspacePrefsFor('coder').defaultCheckout).toBe('current')
  })

  it('follows the app profile when Settings edits no other one', () => {
    $activeGatewayProfile.set('writer')
    render(<CodingWorkspaceSetting />)

    fireEvent.click(screen.getByRole('switch', { name: 'Show coding controls' }))

    expect($codingWorkspacePrefs.get()).toEqual({ writer: { showControls: true } })
  })
})
