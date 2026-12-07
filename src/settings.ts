/**
 * k9o-slack: the install's own settings and how a read of them is judged. A request body never supplies one of them.
 *
 * The read itself (`GET /@<project>/extensions/<slug>/config`, function/config-reader.ts) fails closed: any non-200 answer,
 * malformed or missing value, timeout or `needsReview` is `undefined`, and the caller refuses. There is no fallback to the
 * declared default.
 */

/** The Events API event types the `enabled_event_types` setting may list (src/webhook.ts KNOWN_EVENT_TYPES). */
export const EVENT_TYPES = [
  "message", "app_mention", "reaction_added", "reaction_removed", "channel_created", "channel_archive", "channel_unarchive",
  "member_joined_channel", "member_left_channel", "team_join", "user_change", "app_uninstalled",
] as const;

export const DEFAULT_RATE_LIMIT_PER_MINUTE = 100;
export const RATE_LIMIT_MIN = 1;
export const RATE_LIMIT_MAX = 100_000;
export const MAX_LIST_ITEMS = 100;

/** A channel, private channel, DM or user id, for the ingest lists (ours; the id shape is not specified in Slack's documentation). */
export const CHANNEL_ID_PATTERN = "^[CGDUW][A-Z0-9]{8,20}$";
/** A send target: a channel, a private channel or an existing DM channel (D). Never a user id (U, W): posting to a user id opens a DM the bot was never added to. */
export const SEND_CHANNEL_ID_PATTERN = "^[CGD][A-Z0-9]{8,20}$";
/** The ingest allow list also takes `*`, which means every channel. */
export const INGEST_ALLOW_PATTERN = "^(\\*|[CGDUW][A-Z0-9]{8,20})$";
const ID_RE = new RegExp(CHANNEL_ID_PATTERN);
const SEND_ID_RE = new RegExp(SEND_CHANNEL_ID_PATTERN);
const INGEST_ALLOW_RE = new RegExp(INGEST_ALLOW_PATTERN);

export type InstallSettings = {
  /** -1 = no ceiling. */
  readonly outboundApiRateLimitPerMinute: number;
  readonly enabledEventTypes: readonly string[];
  /** Empty means every channel the bot is in. */
  readonly sendChannelAllowlist: readonly string[];
  readonly sendChannelBlocklist: readonly string[];
  /** Empty means no channel; `*` means every channel. */
  readonly ingestChannelAllowlist: readonly string[];
  readonly ingestChannelBlocklist: readonly string[];
};

export interface SettingsReader {
  read(): Promise<InstallSettings | undefined>;
}

function idList(v: unknown, re: RegExp): string[] | undefined {
  if (!Array.isArray(v) || v.length > MAX_LIST_ITEMS) return undefined;
  if (!v.every((x) => typeof x === "string" && x.length <= 21 && re.test(x))) return undefined;
  return [...(v as string[])];
}

/** The settings in an answer's `values`, or `undefined` when any one is missing or out of its declared bounds. */
export function parseSettings(v: Record<string, unknown>): InstallSettings | undefined {
  const rate = v["outbound_api_rate_limit_per_minute"];
  const types = v["enabled_event_types"];
  if (typeof rate !== "number" || !Number.isInteger(rate) || !(rate === -1 || (rate >= RATE_LIMIT_MIN && rate <= RATE_LIMIT_MAX))) return undefined;
  if (!Array.isArray(types) || types.length > EVENT_TYPES.length || !types.every((t) => typeof t === "string" && (EVENT_TYPES as readonly string[]).includes(t))) return undefined;
  const sendAllow = idList(v["send_channel_allowlist"], SEND_ID_RE);
  const sendBlock = idList(v["send_channel_blocklist"], SEND_ID_RE);
  const ingAllow = idList(v["ingest_channel_allowlist"], INGEST_ALLOW_RE);
  const ingBlock = idList(v["ingest_channel_blocklist"], ID_RE);
  if (sendAllow === undefined || sendBlock === undefined || ingAllow === undefined || ingBlock === undefined) return undefined;
  return {
    outboundApiRateLimitPerMinute: rate,
    enabledEventTypes: [...(types as string[])],
    sendChannelAllowlist: sendAllow,
    sendChannelBlocklist: sendBlock,
    ingestChannelAllowlist: ingAllow,
    ingestChannelBlocklist: ingBlock,
  };
}

/** Send: the block list always applies; an empty allow list means every channel the bot is in. */
export function sendChannelPasses(id: string, s: Pick<InstallSettings, "sendChannelAllowlist" | "sendChannelBlocklist">): boolean {
  if (s.sendChannelBlocklist.includes(id)) return false;
  return s.sendChannelAllowlist.length === 0 || s.sendChannelAllowlist.includes(id);
}

/** Ingest: the block list always applies; the allow list must hold `*` or the id (an empty list passes no channel). */
export function ingestChannelPasses(id: string, s: Pick<InstallSettings, "ingestChannelAllowlist" | "ingestChannelBlocklist">): boolean {
  if (s.ingestChannelBlocklist.includes(id)) return false;
  return s.ingestChannelAllowlist.includes("*") || s.ingestChannelAllowlist.includes(id);
}
