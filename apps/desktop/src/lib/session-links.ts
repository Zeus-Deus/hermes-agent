import type { ReadableAtom } from 'nanostores'

/** Register `data: { links }` to group loaded chats in the sidebar. */
export const SESSION_LINKS_AREA = 'sessionList.links'

export interface SessionLinkEndpoint {
  connectionId: string
  /** The answering gateway's install_id, not a machine label. */
  installId: string
  /** Public profile in the machine roster. */
  profile: string
  /** Profile actually served, equal to profile unless aliased. */
  targetProfile: string
  /** Durable stored session identifier, never a runtime id. */
  sessionId: string
}

export interface SessionLink {
  parent: SessionLinkEndpoint
  child: SessionLinkEndpoint
}

export interface SessionLinksContribution {
  links: ReadableAtom<readonly SessionLink[]>
}
