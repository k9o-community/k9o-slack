/**
 * ingestDelivery — the stateless webhook ingest the packaged function runs.
 *
 * Reached only for a delivery the platform gateway already verified
 * (`webhook_ingress[signature_scheme=slack-v0]`); no signature is checked and no
 * signing secret is read here. The function holds no install state and no
 * module state (a function process may start cold): everything it needs is in
 * the delivery and the per-dispatch client's `tables`.
 *
 * Idempotency (gateway delivery is at-least-once, a throw is retried):
 *   - the key is Slack's `event_id` inside the signed body (the gateway's
 *     `deliveryId` is the fallback only when the body has no `event_id`);
 *   - the ledger row in `slack_events` is written LAST, so a retry after a
 *     partial failure finds no ledger row and re-applies the entity upserts,
 *     which are idempotent on their composite primary keys;
 *   - a retry after full success finds the ledger row and returns `duplicate`.
 *
 * url_verification: the GATEWAY answers Slack's handshake itself (200 with the
 * challenge) and never enqueues it, so it should not reach
 * this function. If one does, it is acknowledged and ignored with no table
 * access and no echo.
 *
 * Not guaranteed here: ordering. Slack does not order deliveries, and entity
 * upserts are last-write-wins.
 *
 * Not materialised (no table or no event source for it in this schema):
 *   - reaction_added / reaction_removed: `slack_reactions` does not exist, so
 *     these are ledgered only;
 *   - app_uninstalled: ledgered only (there is no workspace or sync table).
 *
 * People: a message event carries only the author's Slack id and no email, so the message row keeps no author.
 * A `team_join` / `user_change` row is written only when Slack returned an email.
 */
import {
  extractChannelRow,
  extractMessageRow,
  extractUrlVerificationChallenge,
  extractUserRow,
  normaliseWebhook,
  type NormalisedEvent,
} from "./webhook.ts";
import { EVENT_TYPES, ingestChannelPasses, type InstallSettings } from "./settings.ts";

/** The slice of `k9o.tables` this ingest uses (structural, so tests inject a fake). */
export type IngestTables = {
  upsert(
    tableName: string,
    row: Record<string, unknown>,
    opts?: { conflictTarget?: string[] },
  ): Promise<{ rowCount: number }>;
  query(
    tableName: string,
    filter?: Record<string, unknown>,
    opts?: { limit?: number },
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type IngestDelivery = {
  deliveryId: string;
  body: string;
  json?: unknown;
};

export type IngestResult =
  | { status: "applied"; eventId: string; eventType: string; tablesWritten: string[] }
  | { status: "duplicate"; eventId: string }
  | { status: "ignored"; reason: string };

function parseBody(delivery: IngestDelivery): Record<string, unknown> | null {
  if (delivery.json !== null && typeof delivery.json === "object" && !Array.isArray(delivery.json)) {
    return delivery.json as Record<string, unknown>;
  }
  try {
    const parsed: unknown = JSON.parse(delivery.body);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through: a signed body that is not a JSON object is acknowledged and ignored
  }
  return null;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** `event` may arrive as a non-object on a malformed body; normalise defensively. */
function safeNormalise(body: Record<string, unknown>): NormalisedEvent {
  const ev = body["event"];
  if (ev !== undefined && (ev === null || typeof ev !== "object" || Array.isArray(ev))) {
    return normaliseWebhook({ ...body, event: {} });
  }
  return normaliseWebhook(body);
}

/**
 * First returned row whose every filter column equals the requested value.
 * Tolerates a gateway that ignores the filter (it can only miss a duplicate,
 * never invent one); a missed duplicate is harmless because entity upserts are
 * idempotent.
 */
export function rowWithKey(
  rows: Array<Record<string, unknown>>,
  filter: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const entries = Object.entries(filter);
  return rows.find((r) => entries.every(([k, v]) => r[k] === v));
}

export async function ingestDelivery(
  delivery: IngestDelivery,
  tables: IngestTables,
  nowMs: number = Date.now(),
): Promise<IngestResult> {
  const body = parseBody(delivery);
  if (body === null) return { status: "ignored", reason: "body is not a JSON object" };

  if (extractUrlVerificationChallenge(body) !== null) {
    return { status: "ignored", reason: "url_verification is answered by the gateway" };
  }

  const normalised = safeNormalise(body);
  const eventId = normalised.eventId !== "" ? normalised.eventId : delivery.deliveryId;
  if (eventId === "") return { status: "ignored", reason: "no event_id and no delivery id" };
  const event: NormalisedEvent = { ...normalised, eventId, receivedAtMs: nowMs };

  const seen = await tables.query("slack_events", { event_id: eventId }, { limit: 1 });
  if (rowWithKey(seen.rows, { event_id: eventId }) !== undefined) return { status: "duplicate", eventId };

  const written: string[] = [];
  const stamp = iso(nowMs);

  const message = extractMessageRow(event);
  if (message !== null && message.teamId !== "" && message.channelId !== "" && message.ts !== "") {
    await tables.upsert(
      "slack_messages",
      {
        team_id: message.teamId,
        channel_id: message.channelId,
        ts: message.ts,
        thread_ts: message.threadTs,
        text: message.text,
        subtype: message.subtype,
        is_bot: message.isBot,
        last_event_at: stamp,
      },
      { conflictTarget: ["team_id", "channel_id", "ts"] },
    );
    written.push("slack_messages");
  }

  const channel = extractChannelRow(event);
  if (channel !== null && channel.teamId !== "" && channel.channelId !== "") {
    await tables.upsert(
      "slack_channels",
      {
        team_id: channel.teamId,
        channel_id: channel.channelId,
        name: channel.name,
        is_private: channel.isPrivate,
        is_archived: channel.isArchived,
        created_at_slack: channel.createdAt,
        last_event_at: stamp,
      },
      { conflictTarget: ["team_id", "channel_id"] },
    );
    written.push("slack_channels");
  }

  // A user row exists only for a person whose email Slack returned; the email is the erasure subject. A user the
  // event carries without an email is not stored at all (no id, no name), and neither is a message's author.
  const user = extractUserRow(event);
  const userEmail = user === null ? "" : user.email.trim().toLowerCase();
  if (user !== null && user.teamId !== "" && user.userId !== "" && userEmail !== "") {
    await tables.upsert(
      "slack_users",
      {
        team_id: user.teamId,
        user_id: user.userId,
        name: user.name,
        real_name: user.realName,
        // Stored trimmed and lower-cased so subject erasure, which matches the address, finds the row.
        email: userEmail,
        is_bot: user.isBot,
        is_admin: user.isAdmin,
        deleted: user.deleted,
        last_event_at: stamp,
      },
      { conflictTarget: ["team_id", "user_id"] },
    );
    written.push("slack_users");
  }

  // The ledger row is the dedupe marker and goes last.
  await tables.upsert(
    "slack_events",
    {
      event_id: eventId,
      envelope_type: event.envelopeType,
      event_type: event.eventType,
      team_id: event.teamId,
      app_id: event.appId,
      event_time: event.eventTimeSeconds,
      payload: ledgerPayload(event.payload),
      received_at: stamp,
    },
    { conflictTarget: ["event_id"] },
  );
  written.push("slack_events");

  return { status: "applied", eventId, eventType: event.eventType, tablesWritten: written };
}

/**
 * What the dedupe ledger keeps of an event: ids and types only, never the envelope. The verbatim envelope carries
 * message text, files, the authorising-app list and the legacy verification key, and the ledger is plain operational
 * storage with no retention. The tables that need a field (slack_messages and the others) keep that field themselves.
 */
export function ledgerPayload(envelope: Record<string, unknown>): Record<string, unknown> {
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const ev = envelope["event"];
  const inner = ev !== null && typeof ev === "object" && !Array.isArray(ev) ? (ev as Record<string, unknown>) : {};
  const ch = inner["channel"];
  const channel =
    typeof ch === "string"
      ? ch
      : ch !== null && typeof ch === "object"
        ? str((ch as Record<string, unknown>)["id"])
        : null;
  return {
    event_id: str(envelope["event_id"]),
    type: str(envelope["type"]),
    event_type: str(inner["type"]),
    team_id: str(envelope["team_id"]),
    api_app_id: str(envelope["api_app_id"]),
    event_time: num(envelope["event_time"]),
    channel,
    ts: str(inner["ts"]),
  };
}

/** One row per label: an integer count of events acknowledged and dropped. No row per delivery or per event, no channel or event id. */
export const DROPPED_TABLE = "slack_dropped_counts";
/** The label suffix for an event type that is not one of the twelve, so the body can never add a row per value. */
export const OTHER_EVENT_KEY = "other";
/** The event types whose rows are keyed by one channel id, and so are held to the ingest channel lists. */
const CHANNEL_KEYED = new Set(["message", "app_mention", "channel_created", "channel_archive", "channel_unarchive"]);

/** The install's settings, or `undefined` when they could not be read. */
export type IngestSettingsReader = () => Promise<InstallSettings | undefined>;

async function countDrop(tables: IngestTables, label: string): Promise<void> {
  const { rows } = await tables.query(DROPPED_TABLE, { label }, { limit: 1 });
  const row = rowWithKey(rows, { label });
  const before = row === undefined ? 0 : Number(row["count"]);
  await tables.upsert(DROPPED_TABLE, { label, count: (Number.isInteger(before) && before >= 0 ? before : 0) + 1 }, { conflictTarget: ["label"] });
}

function channelIdOf(inner: Record<string, unknown>): string | undefined {
  const ch = inner["channel"];
  if (typeof ch === "string") return ch;
  if (ch !== null && typeof ch === "object" && !Array.isArray(ch)) {
    const id = (ch as Record<string, unknown>)["id"];
    return typeof id === "string" ? id : undefined;
  }
  return undefined;
}

/**
 * `ingestDelivery` behind the install's `enabled_event_types` and ingest channel lists. The gateway has already verified the
 * signature; this function holds no key. An event whose type is not listed counts under `type:<type>` (`type:other` for a type
 * that is not one of the twelve); an event of a listed type in a channel the lists refuse counts under `channel:<type>`. A dropped
 * event writes nothing else. When the settings cannot be read this throws before anything is written, so the gateway retries.
 */
export async function ingestWithSettings(
  delivery: IngestDelivery,
  tables: IngestTables,
  readSettings: IngestSettingsReader,
  nowMs: number = Date.now(),
): Promise<IngestResult> {
  const settings = await readSettings();
  if (settings === undefined) throw new Error("settings_unavailable: the install settings could not be read; the delivery was not recorded");
  const body = parseBody(delivery);
  if (body === null || extractUrlVerificationChallenge(body) !== null) return ingestDelivery(delivery, tables, nowMs);

  const ev = body["event"];
  const inner = ev !== null && typeof ev === "object" && !Array.isArray(ev) ? (ev as Record<string, unknown>) : {};
  const rawType = typeof inner["type"] === "string" ? inner["type"] : "";
  const type = (EVENT_TYPES as readonly string[]).includes(rawType) ? rawType : OTHER_EVENT_KEY;

  if (!settings.enabledEventTypes.includes(type)) {
    await countDrop(tables, `type:${type}`);
    return { status: "ignored", reason: "event type is not enabled" };
  }
  if (CHANNEL_KEYED.has(type)) {
    const id = channelIdOf(inner);
    if (id !== undefined && !ingestChannelPasses(id, settings)) {
      await countDrop(tables, `channel:${type}`);
      return { status: "ignored", reason: "channel is not allowed" };
    }
  }
  return ingestDelivery(delivery, tables, nowMs);
}
