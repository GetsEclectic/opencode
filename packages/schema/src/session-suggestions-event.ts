export * as SessionSuggestionsEvent from "./session-suggestions-event.js"

import { Schema } from "effect"
import { Event } from "./event.js"
import { optional } from "./schema.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"

/** The most suggested replies a Session offers after a turn. */
export const MAX = 3

/**
 * Predicted next user messages for a root Session, offered as one-tap replies after an assistant turn completes.
 * An empty list clears them, for example when a new prompt starts the next turn. Not persisted.
 */
export const Suggestions = Event.ephemeral({
  type: "session.suggestions",
  identifier: "SessionSuggestionsUpdated",
  schema: {
    sessionID: SessionID,
    /** The assistant message the suggestions follow. */
    messageID: optional(SessionMessage.ID),
    suggestions: Schema.Array(Schema.String),
  },
})

export const Definitions = Event.inventory(Suggestions)
