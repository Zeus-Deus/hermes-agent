import { type RefObject, useEffect, useLayoutEffect, useState } from 'react'

import { saveThreadScrollPosition, type ThreadScrollState, threadScrollStorageKey } from '@/store/thread-scroll'

import { holdSessionSwitching } from './session-switching'

// Bind persistence to this transcript, not whichever Bot most recently
// changed the global profile. Visibility changes do not transfer ownership.
export function useThreadScrollStorageKey(sessionKey: string | null | undefined, scrollProfile: string | undefined): string {
  const [scrollOwner, setScrollOwner] = useState(() => ({
    sessionKey,
    profile: scrollProfile,
    storageKey: threadScrollStorageKey(scrollProfile)
  }))

  if (scrollOwner.sessionKey !== sessionKey || scrollOwner.profile !== scrollProfile) {
    setScrollOwner({ sessionKey, profile: scrollProfile, storageKey: threadScrollStorageKey(scrollProfile) })
  }

  return scrollOwner.storageKey
}

export function useThreadScrollFlush(
  sessionKey: string | null | undefined,
  scrollStorageKey: string,
  loadSettledRef: RefObject<boolean>,
  restoredContentKeyRef: RefObject<string | null | undefined>,
  liveScrollStateRef: RefObject<ThreadScrollState>
): void {
  // Persist the live position on app close, so a reading position survives a
  // quit without a session switch (the switch cleanup only runs on
  // committed switches). Guarded by the same restored-content gate AND the
  // settled gate — a close mid-settle must not persist transient clamped
  // metrics.
  useEffect(() => {
    const storageKey = scrollStorageKey

    const flush = () => {
      if (sessionKey && loadSettledRef.current && restoredContentKeyRef.current === sessionKey) {
        saveThreadScrollPosition(sessionKey, liveScrollStateRef.current, storageKey)
      }
    }

    window.addEventListener('beforeunload', flush)

    return () => window.removeEventListener('beforeunload', flush)
  }, [liveScrollStateRef, loadSettledRef, restoredContentKeyRef, scrollStorageKey, sessionKey])
}

export function useThreadLoadingMask(scrollRef: RefObject<HTMLElement | null>, paneVisible: boolean, sessionLoading: boolean) {
  // The load phase of a switch: the route names a session whose transcript
  // has not arrived. The restore loop above takes over the marker when it does.
  useLayoutEffect(() => {
    if (!sessionLoading || !paneVisible) {
      return
    }

    return holdSessionSwitching(scrollRef.current)
  }, [paneVisible, scrollRef, sessionLoading])
}
