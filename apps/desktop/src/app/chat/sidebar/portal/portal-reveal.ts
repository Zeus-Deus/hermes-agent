import { type RefObject, useEffect, useRef } from 'react'

/** How long a just-selected row keeps itself in view while the sidebar settles: the agents list
 *  shares its height with the sections under it, which grow and shrink as the new chat loads. */
const SETTLE_MS = 2000

/** Scroll only `el`'s scroller, and only when `el` is not fully in view; it then lands in the
 *  middle, so the list's height changing a little afterwards cannot push it back out. */
function revealInScroller(el: HTMLElement, scroller: HTMLElement): void {
  const box = el.getBoundingClientRect()
  const view = scroller.getBoundingClientRect()

  if (box.top >= view.top && box.bottom <= view.bottom) {
    return
  }

  scroller.scrollTop += box.top - view.top - (view.height - box.height) / 2
}

/** A row that becomes the selected agent scrolls itself into the sidebar's view: a new agent
 *  sorts wherever its name lands, often below the fold, and opening its chat used to leave the
 *  selected row out of sight. Already-visible rows do not move, and the list stops following
 *  the row the moment the user scrolls it themselves. */
export function useRevealWhenSelected<T extends HTMLElement>(selected: boolean): RefObject<null | T> {
  const ref = useRef<null | T>(null)

  useEffect(() => {
    const el = ref.current
    // The agents' FadeScroll already identifies the scroll owner. Walking up
    // reading overflowY forced layout of the incoming chat during the switch.
    const scroller = selected ? el?.closest<HTMLElement>('.portal-section-scroll') : null

    if (!el || !scroller) {
      return
    }

    if (typeof ResizeObserver === 'undefined') {
      revealInScroller(el, scroller)

      return
    }

    // The initial observation is delivered after layout, before paint. This
    // also avoids measuring a list hidden behind another sidebar.
    const follow = new ResizeObserver(() => revealInScroller(el, scroller))
    const stop = () => follow.disconnect()
    const timer = setTimeout(stop, SETTLE_MS)
    follow.observe(scroller)
    scroller.addEventListener('wheel', stop, { once: true, passive: true })
    scroller.addEventListener('pointerdown', stop, { once: true })

    return () => {
      clearTimeout(timer)
      stop()
      scroller.removeEventListener('wheel', stop)
      scroller.removeEventListener('pointerdown', stop)
    }
  }, [selected])

  return ref
}
