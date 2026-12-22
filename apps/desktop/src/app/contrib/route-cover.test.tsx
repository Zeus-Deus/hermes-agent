import { useStore } from '@nanostores/react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { useLayoutEffect, useRef } from 'react'
import { MemoryRouter, Route, useNavigate } from 'react-router'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'

import { usePortalZoneHeader } from '@/app/redesign/portal-conversation-header'
import { usePaneVisible } from '@/components/pane-shell/pane-visibility'
import { group } from '@/components/pane-shell/tree/model'
import { $routeCollapsedPanes } from '@/components/pane-shell/tree/store-route-collapse'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { registry } from '@/contrib/registry'
import { $shellChoice } from '@/store/shell-variant'

import { KeptChatRoutes, LayoutTreeCover } from './route-cover'
import { SimplifiedNavigationSurface } from './simplified-navigation-surface'

afterEach(cleanup)

let go: (to: string) => void = () => undefined

function Navigator() {
  go = useNavigate()

  return null
}

// The redesign's nesting: a route overlay covers the whole layout tree, and inside it the kept chat
// is covered by any workspace page.
function Shell() {
  return (
    <MemoryRouter initialEntries={['/s1']}>
      <Navigator />
      <LayoutTreeCover>
        <KeptChatRoutes
          chat={<Route element={<textarea aria-label="Composer" />} path="/:sessionId" />}
          pages={<Route element={<p>Library</p>} path="/artifacts" />}
        />
      </LayoutTreeCover>
    </MemoryRouter>
  )
}

const composer = () => screen.getByLabelText('Composer')

it('keeps zone headers quiet between chats but hides their controls behind an overlay', () => {
  const previous = $shellChoice.get()
  const dispose = registry.register({
    area: 'panes',
    id: 'workspace',
    title: 'My chat',
    data: { placement: 'main' },
    render: () => null
  })
  onTestFinished(() => {
    dispose()
    $shellChoice.set(previous)
  })
  $shellChoice.set(true)
  const node = group(['workspace'], { id: 'main' })
  let paints = 0

  function Zone() {
    const chrome = usePortalZoneHeader(node, {
      active: 'workspace',
      isCollapsePane: () => false,
      paneFor: id => registry.getArea('panes').find(c => c.id === id),
      shown: node.panes
    })
    paints += 1

    return chrome.conversationHeader
  }

  const { container } = render(
    <MemoryRouter initialEntries={['/first']}>
      <Navigator />
      <LayoutTreeCover>
        <Zone />
      </LayoutTreeCover>
    </MemoryRouter>
  )
  const controls = () => container.querySelector('[data-slot="portal-chat-bar-tools"]')
  expect(controls()).not.toBeNull()
  paints = 0
  act(() => go('/second'))
  expect(paints).toBe(0)
  act(() => go('/settings'))
  expect(controls()).toBeNull()
  act(() => go('/second'))
  expect(controls()).not.toBeNull()
})

/** Opening a cover makes the chat inert, which blurs it in a browser (jsdom only marks it). */
function leaveChatFor(to: string) {
  act(() => go(to))
  act(() => composer().blur())
}

it('keeps the chat mounted, inert and hidden under an overlay and under a page', () => {
  render(<Shell />)
  const kept = composer()

  leaveChatFor('/settings')
  expect(kept.closest('[inert]')).not.toBeNull()

  act(() => go('/artifacts'))
  expect(screen.getByText('Library')).toBeTruthy()
  expect(composer()).toBe(kept)
  expect(kept.closest('[aria-hidden="true"]')).not.toBeNull()
  expect(kept.closest('[inert]')).not.toBeNull()
})

it('gives focus back to the chat only once the chat itself is uncovered', () => {
  render(<Shell />)
  act(() => composer().focus())

  leaveChatFor('/settings')
  // The overlay gives way to a page: the layout tree uncovers but the chat stays covered, so the
  // focus the tree remembers (the composer) must not be handed back into the still-inert chat.
  act(() => go('/artifacts'))
  expect(document.activeElement).toBe(document.body)

  act(() => go('/s1'))
  expect(document.activeElement).toBe(composer())
})

it('gives focus back to the chat when an overlay closes straight onto it', () => {
  render(<Shell />)
  act(() => composer().focus())

  leaveChatFor('/settings')
  act(() => go('/s1'))
  expect(document.activeElement).toBe(composer())
})

it('flips usePaneVisible to false while covered by an overlay or workspace page', () => {
  function VisibilityProbe({ label }: { label: string }) {
    const visible = usePaneVisible()

    return <span data-visible={String(visible)}>{label}</span>
  }

  render(
    <MemoryRouter initialEntries={['/s1']}>
      <Navigator />
      <LayoutTreeCover>
        <KeptChatRoutes
          chat={<Route element={<VisibilityProbe label="chat" />} path="/:sessionId" />}
          pages={<Route element={<VisibilityProbe label="library" />} path="/artifacts" />}
        />
      </LayoutTreeCover>
    </MemoryRouter>
  )

  expect(screen.getByText('chat').dataset.visible).toBe('true')

  act(() => go('/settings'))
  expect(screen.getByText('chat').dataset.visible).toBe('false')

  act(() => go('/artifacts'))
  expect(screen.getByText('chat').dataset.visible).toBe('false')
  expect(screen.getByText('library').dataset.visible).toBe('true')

  act(() => go('/s1'))
  expect(screen.getByText('chat').dataset.visible).toBe('true')
})

it('uncovers the chat only once the sidebar is back beside it, so it is never laid out at the page width', () => {
  const previous = $shellChoice.get()
  onTestFinished(() => void $shellChoice.set(previous))
  $shellChoice.set(true)
  const seen: (string | undefined)[] = []

  function Sidebar() {
    return <aside data-collapsed={String(useStore($routeCollapsedPanes).has('sessions'))} />
  }

  // Stands for the transcript, which measures itself in the commit that reveals it.
  function Transcript() {
    const visible = usePaneVisible()

    useLayoutEffect(() => {
      if (visible) {
        seen.push(window.document.querySelector('aside')?.dataset.collapsed)
      }
    }, [visible])

    return <p data-visible={String(visible)}>chat</p>
  }

  render(
    <MemoryRouter initialEntries={['/s1']}>
      <RootTooltipProvider>
        <Navigator />
        <SimplifiedNavigationSurface onNavigate={() => undefined} />
        <Sidebar />
        <LayoutTreeCover>
          <KeptChatRoutes
            chat={<Route element={<Transcript />} path="/:sessionId" />}
            pages={<Route element={<p>Library</p>} path="/artifacts" />}
          />
        </LayoutTreeCover>
      </RootTooltipProvider>
    </MemoryRouter>
  )

  for (const page of ['/artifacts', '/settings']) {
    act(() => go(page))
    expect(screen.getByText('chat').dataset.visible).toBe('false')
    seen.length = 0
    act(() => go('/s1'))
    expect(screen.getByText('chat').dataset.visible).toBe('true')
    expect(seen).toEqual(['false'])
  }
})

it('keeps the covered chat at its on-screen size, and gives the real box back before it is measured', () => {
  const observers = new Set<{ callback: ResizeObserverCallback; target?: Element }>()

  vi.stubGlobal(
    'ResizeObserver',
    class {
      entry: { callback: ResizeObserverCallback; target?: Element }
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback }
      }
      observe(target: Element) {
        this.entry.target = target
        observers.add(this.entry)
      }
      unobserve() {}
      disconnect() {
        observers.delete(this.entry)
      }
    }
  )
  onTestFinished(() => void vi.unstubAllGlobals())

  const resize = (width: number, height: number) => {
    for (const { callback, target } of observers) {
      callback([{ contentRect: { height, width }, target } as unknown as ResizeObserverEntry], {} as ResizeObserver)
    }
  }

  const measured: string[] = []

  function Transcript() {
    const visible = usePaneVisible()
    const ref = useRef<HTMLParagraphElement>(null)

    useLayoutEffect(() => {
      if (visible) {
        measured.push(ref.current?.parentElement?.style.width ?? 'missing')
      }
    }, [visible])

    return <p ref={ref}>chat</p>
  }

  render(
    <MemoryRouter initialEntries={['/s1']}>
      <Navigator />
      <KeptChatRoutes
        chat={<Route element={<Transcript />} path="/:sessionId" />}
        pages={<Route element={<p>Library</p>} path="/artifacts" />}
      />
    </MemoryRouter>
  )

  const region = screen.getByText('chat').parentElement!
  act(() => resize(1252, 884))
  act(() => resize(0, 0))
  act(() => go('/artifacts'))
  expect([region.style.width, region.style.height, region.style.maxWidth]).toEqual(['1252px', '884px', '100%'])

  // The page's wider box is not the chat's.
  act(() => resize(1592, 932))
  measured.length = 0
  act(() => go('/s1'))
  expect(measured).toEqual([''])
  expect(region.getAttribute('style') ?? '').toBe('')
  act(() => go('/artifacts'))
  expect(region.style.width).toBe('1252px')
})
