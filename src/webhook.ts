/**
 * k9o-slack — Events API receiver.
 *
 * Deliveries are verified by the gateway (`slack-v0`) before they reach this
 * module; nothing in this file verifies a signature or holds the signing secret.
 *
 * The first interaction with a new Events API subscription is a URL
 * verification handshake: Slack POSTs `{type:"url_verification", challenge}`
 * and expects the extension to return `challenge` verbatim. Subsequent events
 * have `type:"event_callback"`, an `event_id` (the idempotency key) and an
 * `event` envelope.
 */

export type SlackEventType =
  | "message"
  | "app_mention"
  | "reaction_added"
  | "reaction_removed"
  | "channel_created"
  | "channel_archive"
  | "channel_unarchive"
  | "member_joined_channel"
  | "member_left_channel"
  | "team_join"
  | "user_change"
  | "app_uninstalled"
  | "unknown";

export type NormalisedEvent = {
  /** Outer envelope type — `event_callback` for events, `url_verification` for handshake */
  envelopeType: "event_callback" | "url_verification" | "unknown";
  /** Inner event.type when envelopeType === "event_callback"; else "unknown" */
  eventType: SlackEventType;
  /** Slack-issued event identifier (Ev...); empty for handshakes */
  eventId: string;
  /** Slack team_id (T...) — the workspace the event belongs to */
  teamId: string;
  /** Slack app_id (A...) — stable across installs */
  appId: string;
  /** Unix seconds when Slack delivered the event */
  eventTimeSeconds: number;
  /** Inner event object — empty for handshakes */
  event: Record<string, unknown>;
  /** Raw envelope — verbatim for the ledger */
  payload: Record<string, unknown>;
  receivedAtMs: number;
};

const KNOWN_EVENT_TYPES = new Set<string>([
  "message",
  "app_mention",
  "reaction_added",
  "reaction_removed",
  "channel_created",
  "channel_archive",
  "channel_unarchive",
  "member_joined_channel",
  "member_left_channel",
  "team_join",
  "user_change",
  "app_uninstalled",
]);

/**
 * extractUrlVerificationChallenge — pull the `challenge` field for handshake
 * responses. Returns null when the body is not a url_verification envelope.
 */
export function extractUrlVerificationChallenge(body: Record<string, unknown>): string | null {
  if (body["type"] !== "url_verification") return null;
  const challenge = body["challenge"];
  return typeof challenge === "string" && challenge.length > 0 ? challenge : null;
}

/**
 * normaliseWebhook — convert a verified Events API body into a NormalisedEvent.
 *
 * Handles both `event_callback` envelopes (with inner `event`) and
 * `url_verification` handshakes (event left empty).
 */
export function normaliseWebhook(body: Record<string, unknown>): NormalisedEvent {
  const envelopeRaw = String(body["type"] ?? "");
  const envelopeType: NormalisedEvent["envelopeType"] =
    envelopeRaw === "event_callback" || envelopeRaw === "url_verification"
      ? envelopeRaw
      : "unknown";

  const innerEvent = (body["event"] as Record<string, unknown> | undefined) ?? {};
  const innerTypeRaw = String(innerEvent["type"] ?? "");
  const eventType: SlackEventType = (KNOWN_EVENT_TYPES.has(innerTypeRaw) ? innerTypeRaw : "unknown") as SlackEventType;

  return {
    envelopeType,
    eventType,
    eventId: String(body["event_id"] ?? ""),
    teamId: String(body["team_id"] ?? ""),
    appId: String(body["api_app_id"] ?? ""),
    eventTimeSeconds: Number(body["event_time"] ?? 0),
    event: innerEvent,
    payload: body,
    receivedAtMs: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Entity extractors — pull row shapes for materialised view inserts
// ---------------------------------------------------------------------------

export type MessageRow = {
  teamId: string;
  channelId: string;
  ts: string;          // Slack message ts (also functions as the message ID within channel)
  threadTs: string;    // empty when not a thread reply
  userId: string;
  text: string;
  subtype: string;     // "" for normal messages; "bot_message" | "channel_join" | etc.
  isBot: boolean;
  lastEventAtMs: number;
};

export function extractMessageRow(event: NormalisedEvent): MessageRow | null {
  if (event.eventType !== "message" && event.eventType !== "app_mention") return null;
  const e = event.event;
  return {
    teamId: event.teamId,
    channelId: String(e["channel"] ?? ""),
    ts: String(e["ts"] ?? ""),
    threadTs: String(e["thread_ts"] ?? ""),
    userId: String(e["user"] ?? ""),
    text: String(e["text"] ?? ""),
    subtype: String(e["subtype"] ?? ""),
    isBot: e["bot_id"] !== undefined,
    lastEventAtMs: event.receivedAtMs,
  };
}

export type ChannelRow = {
  teamId: string;
  channelId: string;
  name: string;
  isPrivate: boolean;
  isArchived: boolean;
  createdAt: number;
  lastEventAtMs: number;
};

export function extractChannelRow(event: NormalisedEvent): ChannelRow | null {
  if (
    event.eventType !== "channel_created" &&
    event.eventType !== "channel_archive" &&
    event.eventType !== "channel_unarchive"
  ) {
    return null;
  }
  const ch = event.event["channel"] as Record<string, unknown> | undefined;
  if (!ch) return null;
  return {
    teamId: event.teamId,
    channelId: String(ch["id"] ?? ""),
    name: String(ch["name"] ?? ""),
    isPrivate: Boolean(ch["is_private"]),
    isArchived: event.eventType === "channel_archive" ? true : Boolean(ch["is_archived"]),
    createdAt: Number(ch["created"] ?? 0),
    lastEventAtMs: event.receivedAtMs,
  };
}

export type UserRow = {
  teamId: string;
  userId: string;
  name: string;
  realName: string;
  email: string;
  isBot: boolean;
  isAdmin: boolean;
  deleted: boolean;
  lastEventAtMs: number;
};

export function extractUserRow(event: NormalisedEvent): UserRow | null {
  if (event.eventType !== "team_join" && event.eventType !== "user_change") return null;
  const user = event.event["user"] as Record<string, unknown> | undefined;
  if (!user) return null;
  const profile = user["profile"] as Record<string, unknown> | undefined;
  return {
    teamId: event.teamId,
    userId: String(user["id"] ?? ""),
    name: String(user["name"] ?? ""),
    realName: String(user["real_name"] ?? profile?.["real_name"] ?? ""),
    email: String(profile?.["email"] ?? ""),
    isBot: Boolean(user["is_bot"]),
    isAdmin: Boolean(user["is_admin"]),
    deleted: Boolean(user["deleted"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

export type ReactionRow = {
  teamId: string;
  channelId: string;
  ts: string;          // Slack ts of the message being reacted to
  userId: string;      // user who reacted
  reaction: string;    // emoji name (no colons), e.g. "thumbsup"
  added: boolean;      // true for reaction_added, false for reaction_removed
  lastEventAtMs: number;
};

export function extractReactionRow(event: NormalisedEvent): ReactionRow | null {
  if (event.eventType !== "reaction_added" && event.eventType !== "reaction_removed") return null;
  const e = event.event;
  const item = e["item"] as Record<string, unknown> | undefined;
  return {
    teamId: event.teamId,
    channelId: String(item?.["channel"] ?? ""),
    ts: String(item?.["ts"] ?? ""),
    userId: String(e["user"] ?? ""),
    reaction: String(e["reaction"] ?? ""),
    added: event.eventType === "reaction_added",
    lastEventAtMs: event.receivedAtMs,
  };
}
