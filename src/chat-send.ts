/**
 * chat: post one message to one Slack channel, DM or user id through `chat.postMessage`.
 *
 * Deterministic broker, no inference. The recipient id and the text are sent as given and are never written to a table, a log,
 * an error or a reason. Core holds the bot token and adds it to the request; this file sets no credential header.
 *
 * Before any call, in this order: the frame is checked, the install settings are read (unreadable refuses), the recipient is
 * checked against the send block list and allow list (an empty allow list means every channel the bot is in), and the
 * per-minute ceiling is counted once per frame. No call is made on any refusal. Only a 429 that carries Retry-After is tried
 * again, up to three tries, and only while the waits fit inside the frame's deadline. Slack's own text never reaches an answer.
 *
 * LOCAL TYPES: the SDK carries no `messaging.send` frame yet. Shapes follow core dev (services/gateway/src/messaging/providers.ts).
 */
import { sendChannelPasses, type SettingsReader } from "./settings.ts";

export const SLACK_ROLE = "slack-bot";
export const POST_MESSAGE_PATH = "/api/chat.postMessage";
export const MAX_ATTEMPTS = 3;
/** Core stops waiting for a provider send after 20 s (PROVIDER_SEND_TIMEOUT_MS). Waits plus calls must fit inside what is left of it. */
export const FRAME_BUDGET_MS = 15_000;
export const RATE_TABLE = "slack_rate_counters";

export type ChatFrame = {
  readonly kind: "messaging.send";
  readonly channel: "chat";
  readonly sendId: string;
  readonly recipientIndex: number;
  readonly to: string;
  readonly text?: string;
  readonly approval?: unknown;
  readonly template?: unknown;
};

export type FailureCode =
  | "K9O_MESSAGING_PROVIDER_UNAVAILABLE"
  | "recipient_invalid"
  | "message_invalid"
  | "approval_unsupported"
  | "setup_fault"
  | "settings_unavailable"
  | "K9O_FEATURE_DISABLED"
  | "K9O_RATE_LIMITED"
  | "rate_counter_unavailable"
  | "credential_not_bound";

export type SendResult =
  | { readonly result: "accepted"; readonly providerMessageId: string }
  | { readonly result: "failed"; readonly code: FailureCode; readonly reason: string };

export type ChatRequest = { method: "POST"; url: string; headers: Record<string, string>; body: string };
export type SenderResponse = { status: number; headers: Record<string, string>; body: string };

export interface AuthenticatedSender {
  send(role: string, request: ChatRequest): Promise<SenderResponse>;
}
export interface CredentialsClient {
  send(role: string, request: ChatRequest): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>;
}

export function credentialsSender(credentials: CredentialsClient): AuthenticatedSender {
  return {
    async send(role, request) {
      const res = await credentials.send(role, request);
      return { status: res.status, headers: res.headers, body: new TextDecoder().decode(res.body) };
    },
  };
}

export const refusingSender: AuthenticatedSender = {
  async send(): Promise<SenderResponse> {
    throw new Error("no authenticated sender is wired; no request was made");
  },
};

const SEND_ID = /^[A-Za-z0-9._:~/-]{1,128}$/;
/** A channel, private channel or existing DM channel id (C, G, D). A name is never sent: Slack resolves names loosely. A user id (U, W) is refused:
 *  posting to one opens a DM the bot was never added to, which breaks "an empty allowlist means every channel the bot is in". */
const SLACK_ID = /^[CGD][A-Z0-9]{8,20}$/;
/** Slack truncates a message past 40000 characters and recommends at most 4000; we refuse past 40000. */
const MAX_TEXT = 40_000;

export function parseChatFrame(raw: unknown): ChatFrame | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const f = raw as Record<string, unknown>;
  if (f["kind"] !== "messaging.send" || f["channel"] !== "chat") return undefined;
  if (typeof f["sendId"] !== "string" || !SEND_ID.test(f["sendId"])) return undefined;
  if (typeof f["recipientIndex"] !== "number" || !Number.isInteger(f["recipientIndex"])) return undefined;
  if (typeof f["to"] !== "string") return undefined;
  return raw as ChatFrame;
}

const RECIPIENT_INVALID = new Set(["channel_not_found", "is_archived", "not_in_channel", "user_not_found", "cannot_dm_bot", "restricted_action", "user_disabled", "channel_not_found_or_not_visible"]);
const MESSAGE_INVALID = new Set(["msg_too_long", "no_text", "too_many_attachments", "invalid_blocks"]);
const SETUP_FAULT = new Set(["invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive", "missing_scope", "no_permission", "org_login_required", "ekm_access_denied", "team_access_not_granted", "access_denied", "invalid_arguments_scope"]);
// Retry only a rate limit (429 or Slack's `ratelimited`). A 5xx or a server-side error name answers unavailable at once: the send may
// have been taken, so it is never repeated.
const RATE_LIMITED = new Set(["ratelimited", "rate_limited"]);
const SERVER_FAULT = new Set(["fatal_error", "internal_error", "service_unavailable", "request_timeout"]);

const failed = (code: FailureCode, reason: string): SendResult => ({ result: "failed", code, reason });
const unavailable = (reason: string) => failed("K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason);

type SlackAnswer = { ok?: unknown; error?: unknown; channel?: unknown; ts?: unknown };

function answerOf(res: SenderResponse): SlackAnswer | undefined {
  try {
    const v = JSON.parse(res.body) as unknown;
    return v !== null && typeof v === "object" ? (v as SlackAnswer) : undefined;
  } catch {
    return undefined;
  }
}

/** Retry-After in seconds as milliseconds, or `undefined` when the answer carries none that can be read. */
function retryAfterMs(res: SenderResponse): number | undefined {
  const v = Number(res.headers["retry-after"]);
  return res.headers["retry-after"] !== undefined && Number.isFinite(v) && v > 0 ? Math.ceil(v * 1000) : undefined;
}

/** Whether a thrown send error is core saying the role has no credential bound to this install. */
export function isNotBound(e: unknown): boolean {
  return e instanceof Error && (e as { code?: unknown }).code === "K9O_CREDENTIAL_ROLE_UNBOUND";
}

export type RateTables = {
  query(table: string, filter?: Record<string, unknown>, opts?: { limit?: number }): Promise<{ rows: Array<Record<string, unknown>> }>;
  upsert(table: string, row: Record<string, unknown>, opts?: { conflictTarget?: string[] }): Promise<{ rowCount: number }>;
  delete?(table: string, filter: Record<string, unknown>): Promise<unknown>;
};

export type ChatDeps = {
  sender: AuthenticatedSender;
  settings: SettingsReader;
  tables: RateTables;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
};

/** One more frame in this minute, or the refusal. A counter that cannot be read or written refuses (fail closed). */
async function countFrame(deps: ChatDeps, limit: number, now: number): Promise<SendResult | undefined> {
  if (limit === -1) return undefined;
  const bucket = Math.floor(now / 60_000);
  try {
    const { rows } = await deps.tables.query(RATE_TABLE, { minute_bucket: bucket }, { limit: 1 });
    const row = rows.find((r) => Number(r["minute_bucket"]) === bucket);
    const used = row === undefined ? 0 : Number(row["count"]);
    if (!Number.isInteger(used) || used < 0) return failed("rate_counter_unavailable", "rate_counter_unavailable");
    if (used >= limit) return failed("K9O_RATE_LIMITED", "per_minute_limit_reached");
    await deps.tables.upsert(RATE_TABLE, { minute_bucket: bucket, count: used + 1 }, { conflictTarget: ["minute_bucket"] });
  } catch {
    return failed("rate_counter_unavailable", "rate_counter_unavailable");
  }
  try {
    await deps.tables.delete?.(RATE_TABLE, { minute_bucket: bucket - 1 });
  } catch {
    // housekeeping only
  }
  return undefined;
}

export async function handleSend(raw: unknown, deps: ChatDeps): Promise<SendResult> {
  const frame = parseChatFrame(raw);
  if (frame === undefined) return unavailable("frame_malformed");
  if (frame.approval !== undefined) return failed("approval_unsupported", "this provider sends text only");
  if (frame.template !== undefined) return failed("message_invalid", "this provider takes no template");
  if (!SLACK_ID.test(frame.to)) return failed("recipient_invalid", "not_a_slack_id");
  if (typeof frame.text !== "string" || frame.text.length === 0 || [...frame.text].length > MAX_TEXT) return failed("message_invalid", "text_missing_or_too_long");

  const now = deps.nowMs ?? Date.now;
  const started = now();
  const settings = await deps.settings.read().catch(() => undefined);
  if (settings === undefined) return failed("settings_unavailable", "settings_unavailable");
  if (!sendChannelPasses(frame.to, settings)) return failed("K9O_FEATURE_DISABLED", "channel_not_allowed");
  const limited = await countFrame(deps, settings.outboundApiRateLimitPerMinute, started);
  if (limited !== undefined) return limited;

  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const request: ChatRequest = {
    method: "POST",
    url: `https://slack.com${POST_MESSAGE_PATH}`,
    headers: { "content-type": "application/json; charset=utf-8", accept: "application/json" },
    body: JSON.stringify({ channel: frame.to, text: frame.text, unfurl_links: false, unfurl_media: false }),
  };

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let res: SenderResponse;
    try {
      res = await deps.sender.send(SLACK_ROLE, request);
    } catch (e) {
      // One attempt. A transport failure is never repeated: only a 429 is.
      return isNotBound(e) ? failed("credential_not_bound", "credential_not_bound") : unavailable("transport_error");
    }
    const ans = answerOf(res);
    if (res.status === 200 && ans?.ok === true) {
      const ch = typeof ans.channel === "string" ? ans.channel : frame.to;
      const ts = typeof ans.ts === "string" && /^[0-9]{6,12}\.[0-9]{3,8}$/.test(ans.ts) ? ans.ts : undefined;
      return ts === undefined ? unavailable("answer_unreadable") : { result: "accepted", providerMessageId: `${ch}:${ts}` };
    }
    const error = typeof ans?.error === "string" ? ans.error : "";
    if (res.status >= 500 || SERVER_FAULT.has(error)) return unavailable(res.status >= 500 ? `upstream_${res.status}` : "upstream_error");
    if (res.status === 429 || RATE_LIMITED.has(error)) {
      // A 429 means nothing was posted. Try again only with a Retry-After, and only if the wait fits the frame's deadline.
      const wait = retryAfterMs(res);
      if (attempt >= MAX_ATTEMPTS || wait === undefined || now() - started + wait > FRAME_BUDGET_MS) return unavailable("rate_limited");
      await sleep(wait);
      continue;
    }
    if (RECIPIENT_INVALID.has(error)) return failed("recipient_invalid", error);
    if (MESSAGE_INVALID.has(error)) return failed("message_invalid", error);
    if (res.status === 401 || res.status === 403 || SETUP_FAULT.has(error)) return failed("setup_fault", error === "" ? `http_${res.status}` : error);
    // Any other answer: a fixed code, and Slack's own error name is not passed on.
    return unavailable(`http_${res.status}`);
  }
  return unavailable("attempts_exhausted");
}
