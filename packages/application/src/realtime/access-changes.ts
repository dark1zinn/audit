/**
 * Domain events after which someone may have lost access to something they hold open: live
 * connections and presence scopes re-check their access when one is published.
 */
import type { DomainEvent } from "@audit/domain/events"

/** Board and doc event kinds that can change who may see or edit the entity. */
const boardOrDocAccessKinds: Partial<Record<string, true>> = {
  restricted: true,
  access_changed: true,
  moved: true,
  deleted: true,
}

/** Channel event kinds that change who may read the channel. */
const channelAccessKinds: Partial<Record<string, true>> = {
  membership_changed: true,
  access_changed: true,
}

/**
 * True for project, workspace and team changes, board and doc access changes and channel
 * membership or access changes. `MembersChanged` is left to the caller: it names the one user it
 * affects.
 */
export const isAccessChange = (event: DomainEvent): boolean => {
  switch (event._tag) {
    case "ProjectChanged":
    case "WorkspaceUpdated":
    case "TeamsChanged":
      return true
    case "BoardChanged":
    case "DocChanged":
      return boardOrDocAccessKinds[event.kind] === true
    case "ChannelChanged":
      return channelAccessKinds[event.kind] === true
    default:
      return false
  }
}
