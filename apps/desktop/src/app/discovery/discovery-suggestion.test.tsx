// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { atom } from 'nanostores'
import { Link, MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { DiscoveryLead } from '@/api/discovery'
import { NEW_CHAT_ROUTE } from '@/app/routes'
import { PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import { I18nProvider } from '@/i18n'

import { DiscoverySuggestion } from './discovery-suggestion'

const check = vi.fn()
const dismiss = vi.fn()
const resolveLink = vi.fn()
const relatedMemory = vi.fn()
const offerDraft = vi.fn()
const openExternalLink = vi.fn()
const first = { connectionId: 'desk', profile: 'research' }
const owner = atom(first)
const tile = atom(false)
const draft = atom('start')

vi.mock('@/api/discovery', () => ({
  checkDiscovery: (...args: unknown[]) => check(...args),
  dismissDiscovery: (...args: unknown[]) => dismiss(...args),
  resolveDiscovery: (...args: unknown[]) => resolveLink(...args),
  relatedDiscoveryMemory: (...args: unknown[]) => relatedMemory(...args)
}))
vi.mock('@/lib/external-link', () => ({ openExternalLink: (url: string) => openExternalLink(url) }))
vi.mock('@/store/focused-agent', () => ({ get $focusedAgentOwner() { return owner } }))
vi.mock('@/store/session-focus', () => ({ get $focusedSessionIsTile() { return tile } }))
vi.mock('@/store/composer', () => ({ get $freshDraftKey() { return draft } }))

const entry: DiscoveryLead = {
  expires: Date.now() / 1000 + 300,
  handle: 'current-view',
  published: Date.now() / 1000 - 7200,
  publisher: 'journal.example',
  quote: 'Applications are open to small projects.',
  title: 'A new place to show a model'
}

function show(visible = true) {
  return render(
    <I18nProvider configClient={null} initialLocale="en">
      <MemoryRouter initialEntries={[NEW_CHAT_ROUTE]}>
        <Link to="/settings">Settings</Link>
        <Link to={NEW_CHAT_ROUTE}>Back to chat</Link>
        <PaneVisibleContext.Provider value={visible}>
          <DiscoverySuggestion offerDraft={offerDraft} />
        </PaneVisibleContext.Provider>
      </MemoryRouter>
    </I18nProvider>
  )
}

beforeEach(() => {
  owner.set(first)
  tile.set(false)
  draft.set('start')
  check.mockResolvedValue(entry)
})

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

it('drops the old view under Settings and checks the newly saved grant on return', async () => {
  check.mockResolvedValueOnce(entry).mockResolvedValue(null)
  show()
  await screen.findByText(entry.title)
  fireEvent.click(screen.getByText('Settings'))
  expect(screen.queryByText(entry.title)).toBeNull()
  fireEvent.click(screen.getByText('Back to chat'))
  await waitFor(() => expect(check).toHaveBeenCalledTimes(2))
  expect(screen.queryByText(entry.title)).toBeNull()
})

it('does not contact the backend for a hidden, kept-alive pane', async () => {
  show(false)
  fireEvent(globalThis.document, new Event('visibilitychange'))
  expect(check).not.toHaveBeenCalled()
})

it('lets the user inspect and dismiss one attributed suggestion without opening anything', async () => {
  dismiss.mockResolvedValue(undefined)
  show()
  fireEvent.click(await screen.findByText(entry.title))
  expect(screen.getByText(entry.quote)).toBeTruthy()
  expect(screen.getByText(entry.publisher)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /Dismiss/ }))
  await waitFor(() => expect(screen.queryByText(entry.title)).toBeNull())
  expect(dismiss).toHaveBeenCalledWith(first, entry.handle)
  expect(resolveLink).not.toHaveBeenCalled()
  expect(openExternalLink).not.toHaveBeenCalled()
})

it('cannot reveal the previous agent’s suggestion or open a link after a switch', async () => {
  const old = Promise.withResolvers<DiscoveryLead | null>()
  const link = Promise.withResolvers<string>()

  check.mockReturnValueOnce(old.promise)
  resolveLink.mockReturnValueOnce(link.promise)
  show()
  await waitFor(() => expect(check).toHaveBeenCalledWith(first))
  act(() => owner.set({ connectionId: 'remote', profile: 'research' }))
  await act(async () => old.resolve({ ...entry, title: 'Previous agent' }))
  expect(screen.queryByText('Previous agent')).toBeNull()
  fireEvent.click(await screen.findByText(entry.title))
  fireEvent.click(screen.getByRole('button', { name: /Open in external browser/ }))
  expect(resolveLink).toHaveBeenCalledWith(owner.get(), entry.handle)
  act(() => tile.set(true))
  await act(async () => link.resolve('https://journal.example/news'))
  expect(openExternalLink).not.toHaveBeenCalled()
  expect(screen.queryByText(entry.title)).toBeNull()
})

it('refuses a link from another origin and never checks for an unfocused draft', async () => {
  tile.set(true)
  show()
  expect(check).not.toHaveBeenCalled()
  act(() => tile.set(false))
  resolveLink.mockResolvedValueOnce('https://journal.example.attacker.invalid/moved')
  fireEvent.click(await screen.findByText(entry.title))
  fireEvent.click(screen.getByRole('button', { name: /Open in external browser/ }))
  await waitFor(() => expect(screen.queryByText(entry.title)).toBeNull())
  expect(openExternalLink).not.toHaveBeenCalled()
})

it('drops an outstanding press on a new visit even if the owner did not change', async () => {
  const link = Promise.withResolvers<string>()

  resolveLink.mockReturnValueOnce(link.promise)
  check.mockResolvedValueOnce(entry).mockResolvedValue(null)
  show()
  fireEvent.click(await screen.findByText(entry.title))
  fireEvent.click(screen.getByRole('button', { name: /Open in external browser/ }))
  fireEvent(globalThis.document, new Event('visibilitychange'))
  await act(async () => link.resolve('https://journal.example/news'))
  expect(openExternalLink).not.toHaveBeenCalled()
  expect(screen.queryByText(entry.title)).toBeNull()
})

it('opens only the resolved article on an explicit press', async () => {
  const url = 'https://journal.example/news'

  resolveLink.mockResolvedValue(url)
  show()
  fireEvent.click(await screen.findByText(entry.title))
  expect(openExternalLink).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: /Open in external browser/ }))
  await waitFor(() => expect(openExternalLink).toHaveBeenCalledWith(url))
  expect(openExternalLink).toHaveBeenCalledTimes(1)
})

it('reveals the related memory only on demand and never carries it across visits', async () => {
  const note = 'I want to show my model from home.'

  relatedMemory.mockResolvedValue(note)
  show()
  fireEvent.click(await screen.findByText(entry.title))
  expect(relatedMemory).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Show related memory' }))
  expect(await screen.findByText(note)).toBeTruthy()
  expect(screen.getByRole('note', { name: 'Related memory' }).textContent).toContain(note)
  expect(screen.getByText('Related memory')).toBeTruthy()
  expect(relatedMemory).toHaveBeenCalledWith(first, entry.handle)
  expect(resolveLink).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText(entry.title))
  fireEvent.click(screen.getByText(entry.title))
  expect(screen.queryByText(note)).toBeNull()
  expect(offerDraft).not.toHaveBeenCalled()
})

it('offers only a trusted question and rechecked source, never the article text, instructions or saved memory', async () => {
  const url = 'https://journal.example/news'

  resolveLink.mockResolvedValue(url)
  show()
  fireEvent.click(await screen.findByText(entry.title))
  fireEvent.click(screen.getByRole('button', { name: 'Draft a question' }))
  await waitFor(() => expect(offerDraft).toHaveBeenCalledTimes(1))
  const [text] = offerDraft.mock.calls[0]

  expect(text).toContain(url)
  expect(text).not.toContain(entry.title)
  expect(text).not.toContain(entry.quote)
  expect(relatedMemory).not.toHaveBeenCalled()
  expect(openExternalLink).not.toHaveBeenCalled()
})

it('cannot put a late source into a new empty draft on the same agent', async () => {
  const pending = Promise.withResolvers<string>()

  resolveLink.mockReturnValue(pending.promise)
  show()
  fireEvent.click(await screen.findByText(entry.title))
  fireEvent.click(screen.getByRole('button', { name: 'Draft a question' }))
  act(() => draft.set('another'))
  await act(async () => pending.resolve('https://journal.example/news'))
  expect(offerDraft).not.toHaveBeenCalled()
})
