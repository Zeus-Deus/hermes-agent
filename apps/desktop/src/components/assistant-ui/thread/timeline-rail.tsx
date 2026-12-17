import './timeline.css'

import { elementScroll, useVirtualizer } from '@tanstack/react-virtual'
import {
  type ComponentProps,
  type FocusEvent,
  memo,
  type PointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react'

import { isKeyboardFocusVisible, Tip } from '@/components/ui/tooltip'

import { timelineBarWidth, type TimelineEntry } from './timeline-data'

interface TimelineRailProps {
  activeIndex: number
  entries: TimelineEntry[]
  loadingId: string | null
  onJump: (id: string) => void
}

interface TimelineTickProps {
  busy: boolean
  current: boolean
  entry: TimelineEntry
  height: number
  index: number
  jump: RefObject<TimelineRailProps['onJump']>
  onFocusIndex: (index: number) => void
  top: number
}

type PreviewRequest = FocusEvent<HTMLButtonElement> | PointerEvent<HTMLButtonElement>

// The button received the event before its lazy trigger existed. Forward it
// to the slotted Radix handlers so the root provider owns both delays and
// dismissal of any other open tip. A controlled, already-open Tip skips both.
function PreviewAnchor({
  request,
  onFocus,
  onPointerMove,
  onBlur,
  onPointerLeave,
  ...props
}: ComponentProps<'span'> & { request: PreviewRequest }) {
  const handlers = useRef({ request, onFocus, onPointerMove, onBlur, onPointerLeave })
  handlers.current = { request, onFocus, onPointerMove, onBlur, onPointerLeave }
  useLayoutEffect(() => {
    if ('pointerType' in request) {
      handlers.current.onPointerMove?.(request)
    } else {
      // React clears currentTarget after the dispatch, before layout effects.
      handlers.current.onFocus?.({ ...request, currentTarget: request.target })
    }
  }, [request])

  // Moving focus onto the hovered tick is not a leave. Close only when the
  // anchor actually unmounts, not when its input modality changes.
  useLayoutEffect(
    () => () => {
      const current = handlers.current

      if ('pointerType' in current.request) {
        current.onPointerLeave?.(current.request)
      } else {
        current.onBlur?.(current.request)
      }
    },
    []
  )

  return <span {...props} aria-hidden className="pointer-events-none absolute inset-0" />
}

function TickPreview({ label, request, dismiss }: { label: string; request: PreviewRequest; dismiss: () => void }) {
  // Controlled transitions notify the provider synchronously, including the
  // close during unmount when the pointer leaves a virtualized tick.
  const [open, setOpen] = useState(false)

  return (
    <Tip
      label={label}
      onOpenChange={next => (next ? setOpen(true) : dismiss())}
      open={open}
      placement="right-rail"
      sideOffset={8}
      style={TIP_STYLE}
    >
      <PreviewAnchor request={request} />
    </Tip>
  )
}

/**
 * A rail can mount two virtual ranges on a switch: the initial estimate, then the active
 * prompt's range. Keep each tick a plain button until someone requests a preview. The
 * temporary anchor is INSIDE the button, so showing a tip never replaces the focus target.
 */
const TimelineTick = memo(function TimelineTick({
  busy,
  current,
  entry,
  height,
  index,
  jump,
  onFocusIndex,
  top
}: TimelineTickProps) {
  const [preview, setPreview] = useState<PreviewRequest | null>(null)
  const dismiss = () => setPreview(null)

  return (
    <button
      aria-busy={busy || undefined}
      aria-current={current ? 'location' : undefined}
      aria-label={entry.preview}
      className="thread-timeline-tick"
      data-timeline-id={entry.id}
      data-timeline-index={index}
      onBlur={dismiss}
      onClick={() => {
        dismiss()
        jump.current(entry.id)
      }}
      onFocus={event => {
        onFocusIndex(index)
        if (isKeyboardFocusVisible(event.currentTarget)) {
          setPreview(event)
        }
      }}
      onPointerDown={dismiss}
      onPointerEnter={event => {
        if (event.pointerType !== 'touch' && !preview) {
          setPreview(event)
        }
      }}
      onPointerLeave={dismiss}
      style={{ top, height }}
      type="button"
    >
      <span aria-hidden data-index={index} data-slot="timeline-bar" />
      {preview && <TickPreview dismiss={dismiss} label={entry.preview} request={preview} />}
    </button>
  )
})

const TIP_STYLE = { textAlign: 'right' } as const

/**
 * Whether the pointer is over the rail. `:hover` is the browser's hit test and does not call
 * `getBoundingClientRect`. A chat switch can scroll this scroller without a pointerleave, so a
 * stored clientY is not proof the pointer is still over the rail.
 */
const pointerOverRail = (element: HTMLElement): boolean => {
  try {
    return element.matches(':hover')
  } catch {
    return false
  }
}

// Tick pitch is the root font size times a constant. A chat switch remounts the
// rail; reading that font size forces style on the whole document. The rail's
// width is `3rem` (even when height is clamped at 50% for long chats), so
// width changes track root font-size changes without an extra layout read.
let cachedRailPitch = 0
let cachedRailBoxWidth = 0

const railPitch = (element: HTMLElement, boxWidth: number): number => {
  if (cachedRailPitch > 0 && boxWidth > 0 && Math.abs(boxWidth - cachedRailBoxWidth) < 1) {
    return cachedRailPitch
  }

  const rem = parseFloat(getComputedStyle(element.ownerDocument.documentElement).fontSize)

  if (!Number.isFinite(rem) || rem <= 0) {
    return cachedRailPitch
  }

  if (boxWidth > 0) {
    cachedRailBoxWidth = boxWidth
  }

  cachedRailPitch = rem * 0.4375

  return cachedRailPitch
}

/** Only the visible slice owns DOM or tooltip instances. Pointer paint is local. */
export function TimelineRail({ activeIndex, entries, loadingId, onJump }: TimelineRailProps) {
  const root = useRef<HTMLDivElement>(null)
  // A new history window changes the jump handler, not every tick's preview.
  // An interrupted render must leave the visible rail targeting its own window.
  const jump = useRef(onJump)
  useLayoutEffect(() => {
    jump.current = onJump
  }, [onJump])

  // What the pointer paint reads, so its callbacks keep one identity while the active tick moves.
  const active = useRef(activeIndex)
  const hover = useRef<number | null>(null)
  const pointerY = useRef<number | null>(null)
  // Viewport top of the scroller. Its own scrollTop does not move this, so a switch must not
  // re-read it on every scroll event.
  const railTop = useRef<number | null>(null)
  // Last known scroller box. The keep-in-view effect used to read clientHeight
  // and scrollTop on every active tick, which laid out the transcript.
  const viewportHeight = useRef(0)
  const knownScrollTop = useRef(0)
  const suppressScrollRead = useRef(false)
  const frame = useRef(0)
  const focused = useRef(false)
  const pendingFocus = useRef<number | null>(null)

  const [pitch, setPitch] = useState(cachedRailPitch > 0 ? cachedRailPitch : 7)
  const pitchRef = useRef(pitch)
  pitchRef.current = pitch
  const countRef = useRef(entries.length)
  countRef.current = entries.length
  // Pitch the virtualizer's estimates were built with. Starts equal to the first render.
  const measuredPitch = useRef(pitch)

  const keepActiveInView = useCallback((index: number, currentPitch: number) => {
    const scroller = root.current

    if (!scroller || hover.current !== null || focused.current) {
      return
    }

    const height = viewportHeight.current
    const scroll = knownScrollTop.current

    if (height <= 0) {
      return
    }

    const top = index * currentPitch
    const overflow = top + currentPitch - height
    const maxScroll = Math.max(0, countRef.current * currentPitch - height)
    const raw = top < scroll ? top : overflow > scroll ? overflow : scroll
    const next = Math.max(0, Math.min(raw, maxScroll))

    if (next !== scroll) {
      suppressScrollRead.current = true
      knownScrollTop.current = next
      scroller.scrollTop = next
    }
  }, [])

  const virtualizer = useVirtualizer({
    count: entries.length,
    estimateSize: () => pitch,
    getItemKey: index => entries[index].id,
    getScrollElement: () => root.current,
    initialRect: { height: 300, width: 48 },
    // The default observer reads offsetWidth as soon as the rail attaches,
    // laying out the incoming chat during the switch. Share one measurement
    // with the active-tick tracker and use the estimate until it arrives.
    observeElementRect: (instance, notify) => {
      const element = instance.scrollElement
      if (!element) {
        return
      }

      const observer = new ResizeObserver(([entry]) => {
        const { height, width } = entry.contentRect
        railTop.current = null
        const first = !viewportHeight.current
        viewportHeight.current = height
        notify({ height: Math.round(height), width: Math.round(width) })

        if (height > 0 && width > 0) {
          const next = railPitch(element, width)
          if (next > 0) {
            setPitch(next)
          }
          if (first) {
            keepActiveInView(active.current, next || pitchRef.current)
          }
        }
      })

      observer.observe(element)

      return () => observer.disconnect()
    },
    overscan: 4,
    scrollToFn: (offset, options, instance) => {
      // TanStack writes its initial offset on attach. Even scrollTo(0)
      // forces layout. A keyboard Home, unlike that write, has a behavior.
      if (offset || options.adjustments || options.behavior || viewportHeight.current) {
        elementScroll(offset, options, instance)
      }
    }
  })

  const items = virtualizer.getVirtualItems()
  const visibleKey = `${items[0]?.index}:${items.at(-1)?.index}`

  // A chat tab switch remounts the rail at the same pitch the estimates already used. measure()
  // drops that cache and notifies, which is a layout pass the switch does not need. A real pitch
  // change still rebuilds, or ticks stay on the old step; a pointer resting on the rail may too.
  // eslint-disable-next-line hermes-desktop/no-atom-mirrored-ref -- pitch cache for the virtualizer, not an atom mirror
  useEffect(() => {
    const element = root.current
    const over = element ? pointerOverRail(element) : false

    if (measuredPitch.current === pitch && !over) {
      return
    }

    measuredPitch.current = pitch
    virtualizer.measure()
  }, [pitch, virtualizer])

  const paint = useCallback(() => {
    frame.current = 0

    for (const bar of root.current?.querySelectorAll<HTMLElement>('[data-slot="timeline-bar"]') ?? []) {
      const width =
        pointerY.current === null
          ? '0.5rem'
          : `${Number(timelineBarWidth(Number(bar.dataset.index), active.current, hover.current).toFixed(4))}rem`

      if (bar.style.width !== width) {
        bar.style.width = width
      }
    }
  }, [])

  const schedule = useCallback(() => {
    if (!frame.current) {
      frame.current = requestAnimationFrame(paint)
    }
  }, [paint])

  useLayoutEffect(() => {
    active.current = activeIndex
    paint()

    if (pendingFocus.current !== null) {
      const button = root.current?.querySelector<HTMLButtonElement>(`[data-timeline-index="${pendingFocus.current}"]`)

      if (button) {
        button.focus({ preventScroll: true })
        pendingFocus.current = null
      }
    }

    return () => {
      cancelAnimationFrame(frame.current)
      frame.current = 0
    }
  }, [activeIndex, paint, visibleKey])

  // Keep the active tick in view. Every tick is `pitch` tall, so its place is arithmetic: the
  // virtualizer's own scrollToIndex re-measures the scroller for several frames after each call,
  // and the active tick can move on every frame of a fast scroll.
  useEffect(() => {
    keepActiveInView(activeIndex, pitch)
  }, [activeIndex, keepActiveInView, pitch])

  const focusIndex = useCallback(
    (index: number) => {
      pendingFocus.current = null
      focused.current = true
      hover.current = index
      schedule()
    },
    [schedule]
  )

  const updatePointer = useCallback(
    (refreshTop: boolean) => {
      const scroller = root.current

      if (!scroller || pointerY.current === null) {
        return
      }

      if (!refreshTop && !pointerOverRail(scroller)) {
        pointerY.current = null
        railTop.current = null

        if (!focused.current) {
          hover.current = null
        }

        schedule()

        return
      }

      let top = railTop.current

      if (refreshTop || top === null) {
        top = scroller.getBoundingClientRect().top
        railTop.current = top
      }

      const y = pointerY.current - top + scroller.scrollTop
      hover.current = Math.max(0, Math.min(entries.length - 1, y / pitch - 0.5))
      schedule()
    },
    [entries.length, pitch, schedule]
  )

  return (
    <div
      className="thread-timeline-ticks"
      data-slot="thread-timeline-ticks"
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          // A virtual range moving out from under the focused tick has no
          // related target. Only a deliberate move elsewhere cancels its handoff.
          if (event.relatedTarget) {
            pendingFocus.current = null
          }
          focused.current = false
          hover.current = null
          schedule()
        }
      }}
      onKeyDown={event => {
        const index = Number(
          (event.target as HTMLElement).closest<HTMLElement>('[data-timeline-index]')?.dataset.timelineIndex
        )

        const next = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: entries.length - 1 }[event.key]

        if (next === undefined || !Number.isFinite(next)) {
          return
        }

        event.preventDefault()
        const destination = Math.max(0, Math.min(entries.length - 1, next))
        virtualizer.scrollToIndex(destination, { align: 'auto' })
        const button = root.current?.querySelector<HTMLButtonElement>(`[data-timeline-index="${destination}"]`)
        // Only a missing tick needs the next range's focus effect. A queued
        // arrow move would otherwise steal focus back during a later resize.
        pendingFocus.current = button ? null : destination
        button?.focus({ preventScroll: true })
      }}
      onPointerLeave={() => {
        pointerY.current = null
        railTop.current = null
        hover.current = null
        schedule()
      }}
      onPointerMove={event => {
        pointerY.current = event.clientY
        updatePointer(true)
      }}
      onScroll={event => {
        if (suppressScrollRead.current) {
          suppressScrollRead.current = false

          return
        }

        knownScrollTop.current = event.currentTarget.scrollTop
        updatePointer(false)
      }}
      ref={root}
    >
      <div className="thread-timeline-track" style={{ height: virtualizer.getTotalSize() }}>
        {items.map(item => (
          <TimelineTick
            busy={loadingId === entries[item.index].id}
            current={item.index === activeIndex}
            entry={entries[item.index]}
            height={pitch}
            index={item.index}
            jump={jump}
            key={entries[item.index].id}
            onFocusIndex={focusIndex}
            top={item.start}
          />
        ))}
      </div>
    </div>
  )
}
