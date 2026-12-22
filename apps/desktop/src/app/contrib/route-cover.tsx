/**
 * Pages cover the chat; they do not replace it. In the redesign a route overlay (Settings, Agents,
 * Schedules, …) is painted over the whole workspace and a workspace page (Capabilities, Library, …)
 * over the chat inside its pane, while the chat underneath stays mounted: hidden from paint, out of
 * the tab order and the accessibility tree, its transcript scroll, composer draft and focus intact.
 * Returning to the chat is then a visibility flip, not a remount of the transcript and the sidebar.
 * Beside a workspace page the chat sidebar is collapsed for the route, not unmounted
 * (pane-shell/tree/store-route-collapse.ts). Background sessions keep streaming into their stores.
 */
import { useStore } from '@nanostores/react'
import { memo, type ReactNode, type RefObject, useInsertionEffect, useLayoutEffect, useRef, useState } from 'react'
import { type Location, Routes, useLocation } from 'react-router'

import { PaneVisibleContext, usePaneVisible } from '@/components/pane-shell/pane-visibility'
import { $chatOffRoute } from '@/components/pane-shell/tree/store-route-collapse'
import { useRootAttribute } from '@/lib/root-attribute'
import { usePortalShell } from '@/store/shell-variant'

import { appViewForPath, isOverlayView } from '../routes'

import { AtLocation, type RouterLocation, useRouterLocation } from './frozen-location'

/** Remembers the last focused element inside a covered region and gives focus back to it when the
 *  region is uncovered, unless the user has since put focus somewhere else. `inert` blurs it. */
function useFocusReturn(covered: boolean) {
  const ref = useRef<HTMLDivElement>(null)
  const lastFocused = useRef<HTMLElement | null>(null)

  useLayoutEffect(() => {
    const region = ref.current

    if (!region) {
      return
    }

    const remember = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement) {
        lastFocused.current = event.target
      }
    }

    region.addEventListener('focusin', remember)

    return () => region.removeEventListener('focusin', remember)
  }, [])

  useLayoutEffect(() => {
    const target = lastFocused.current
    const focus = document.activeElement

    // A target still under a cover nested in this one (the kept chat when an overlay gives way to a
    // workspace page) cannot take focus, and asking it to would make Chromium bring that hidden
    // subtree's style up to date inside this commit, a 1,500-1,800 element recalc for a long chat.
    // That cover gives focus back itself when it uncovers.
    if (!covered && target?.isConnected && !target.closest('[inert]') && (!focus || focus === document.body)) {
      target.focus({ preventScroll: true })
    }
  }, [covered])

  return ref
}

/** Keeps a covered region at the size it last had on screen. A workspace page drops the chat's header and
 *  sidebar, so the chat under it would grow, and a taller transcript has a shorter scroll range: Chromium
 *  pulls a chat parked at its end up by the header's height, and coming back had to lay it out again, move
 *  it back and mask the jump. An insertion effect, so the real box is back before any layout effect measures. */
function useKeptBox(ref: RefObject<HTMLDivElement | null>, kept: boolean, covered: boolean) {
  const box = useRef<{ height: number; width: number } | null>(null)

  useLayoutEffect(() => {
    const region = ref.current

    if (!region || !kept || covered) {
      return
    }

    const observer = new ResizeObserver(([entry]) => {
      const { height, width } = entry.contentRect

      // A hidden pane measures 0: that is not a size to keep.
      if (height > 0 && width > 0) {
        box.current = { height, width }
      }
    })

    observer.observe(region)

    return () => observer.disconnect()
  }, [covered, kept, ref])

  useInsertionEffect(() => {
    const region = ref.current

    if (!region || !kept || !covered || !box.current) {
      return
    }

    region.style.width = `${box.current.width}px`
    region.style.height = `${box.current.height}px`
    // A window made smaller meanwhile must not leave the pane scrollable under the page.
    region.style.maxWidth = region.style.maxHeight = '100%'

    return () => {
      for (const property of ['width', 'height', 'max-width', 'max-height']) {
        region.style.removeProperty(property)
      }
    }
  }, [covered, kept, ref])
}

interface CoveredRegionProps {
  children: ReactNode
  /** The box it takes: exactly the one its content had without it. */
  className: string
  covered: boolean
  /** Keep the size it had on screen while covered, for a cover that also changes the box around it. */
  keepBox?: boolean
  slot?: string
}

/** A region that something else paints over: skipped by style, layout and paint while covered
 *  (`content-visibility: hidden` keeps its rendering state, so uncovering is a flip, not a rebuild),
 *  inert and hidden from assistive tech. */
function CoveredRegion({ children, className, covered, keepBox = false, slot }: CoveredRegionProps) {
  const ref = useFocusReturn(covered)
  useKeptBox(ref, keepBox, covered)
  const visible = usePaneVisible() && !covered

  useRootAttribute('data-route-covered', covered)

  return (
    <div
      aria-hidden={covered || undefined}
      className={className}
      data-route-covered={covered || undefined}
      data-slot={slot}
      inert={covered || undefined}
      ref={ref}
    >
      <PaneVisibleContext.Provider value={visible}>{children}</PaneVisibleContext.Provider>
    </div>
  )
}

/** The layout tree, covered while a route overlay is open (the redesign; classic overlays float
 *  as cards over the shell they dim, so its tree stays as it is). */
export function LayoutTreeCover({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const covered = usePortalShell() && isOverlayView(appViewForPath(pathname))

  return (
    <CoveredRegion className="portal-workspace-frame flex min-h-0 min-w-0 flex-1" covered={covered} slot="layout-cover">
      {children}
    </CoveredRegion>
  )
}

/** The same place: a fresh navigation key alone must not re-render the kept chat. */
function samePlace(a: Location, b: Location) {
  return a.pathname === b.pathname && a.search === b.search && a.hash === b.hash && a.state === b.state
}

interface ChatAtProps {
  chat: ReactNode
  location: RouterLocation
}

/** The chat's routes at a location of their own. Memoized on it, so while a page covers the chat no
 *  navigation (its own or between pages) re-renders the transcript or anything that reads the router. */
const ChatAt = memo(function ChatAt({ chat, location }: ChatAtProps) {
  return (
    <AtLocation location={location}>
      <Routes>{chat}</Routes>
    </AtLocation>
  )
})

interface KeptChatRoutesProps {
  /** Every route the router reads as a chat location (index, `:sessionId`, redirects). */
  chat: ReactNode
  /** Every other route (workspace pages, plugin pages, overlay paths), painted over the chat. */
  pages: ReactNode
  /** Painted over whichever of the two is showing, which it covers while set (a splash). */
  cover?: ReactNode
}

/** The workspace pane's routes with the chat kept alive under pages. Until the chat has been shown
 *  once (a deep link straight to a page) there is nothing to keep, so nothing renders under it. */
export function KeptChatRoutes({ chat, cover, pages }: KeptChatRoutesProps) {
  const current = useRouterLocation()
  const onChat = appViewForPath(current.location.pathname) === 'chat'
  const [kept, setKept] = useState<RouterLocation | null>(onChat ? current : null)
  const covered = Boolean(cover)
  // The chat sidebar comes back one commit after the route does (NavigationWithChatSidebar, before
  // paint). Uncovering the chat ahead of it styled and laid out the whole transcript at the page's
  // full width, then all of it again beside the sidebar, so wait and do both in that one commit.
  const pageLayout = useStore($chatOffRoute)

  if (onChat && (!kept || !samePlace(kept.location, current.location))) {
    setKept(current)
  }

  return (
    <>
      {kept && (
        <CoveredRegion className="absolute inset-0" covered={!onChat || pageLayout || covered} keepBox>
          <ChatAt chat={chat} location={kept} />
        </CoveredRegion>
      )}
      {!onChat && (
        <CoveredRegion className="absolute inset-0" covered={covered} slot="workspace-page-layer">
          <Routes>{pages}</Routes>
        </CoveredRegion>
      )}
      {cover}
    </>
  )
}
