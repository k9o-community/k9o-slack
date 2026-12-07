import { describe, expect, test } from "bun:test";
import { handleSend, RATE_TABLE, type AuthenticatedSender, type ChatDeps, type ChatRequest, type SenderResponse } from "../src/chat-send.ts";
import { parseSettings, type InstallSettings } from "../src/settings.ts";

const frame = { kind: "messaging.send", channel: "chat", sendId: "s1", recipientIndex: 0, to: "C0123456789", text: "hello" };
const BASE: InstallSettings = { outboundApiRateLimitPerMinute: 100, enabledEventTypes: [], sendChannelAllowlist: [], sendChannelBlocklist: [], ingestChannelAllowlist: ["*"], ingestChannelBlocklist: [] };

function sender(...answers: (SenderResponse | Error)[]) {
  const calls: { role: string; request: ChatRequest }[] = [];
  const s: AuthenticatedSender = {
    async send(role, request) {
      calls.push({ role, request });
      const a = answers.shift()!;
      if (a instanceof Error) throw a;
      return a;
    },
  };
  return { s, calls };
}
const res = (status: number, body: unknown, headers: Record<string, string> = {}): SenderResponse => ({ status, headers, body: JSON.stringify(body) });
const ok = res(200, { ok: true, channel: "C0123456789", ts: "1700000000.000100" });

type Opts = { settings?: Partial<InstallSettings> | undefined | "unreadable"; failQuery?: boolean; failUpsert?: boolean; used?: number };
function world(o: Opts = {}) {
  const rows: Record<string, unknown>[] = o.used === undefined ? [] : [{ minute_bucket: 0, count: o.used }];
  const writes: Record<string, unknown>[] = [];
  let clock = 0;
  const sleeps: number[] = [];
  const deps = (s: AuthenticatedSender): ChatDeps => ({
    sender: s,
    settings: { read: async () => (o.settings === "unreadable" ? undefined : { ...BASE, ...o.settings }) },
    tables: {
      async query(t) { if (o.failQuery) throw new Error("db"); expect(t).toBe(RATE_TABLE); return { rows }; },
      async upsert(t, row) { if (o.failUpsert) throw new Error("db"); expect(t).toBe(RATE_TABLE); writes.push(row); return { rowCount: 1 }; },
    },
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    nowMs: () => clock,
  });
  return { deps, writes, sleeps, advance: (ms: number) => { clock += ms; } };
}
const run = (s: AuthenticatedSender, o: Opts = {}, f: unknown = frame) => handleSend(f, world(o).deps(s));

describe("chat send", () => {
  test("accepts, ids the message channel:ts; the request is exactly the pinned url, headers and body", async () => {
    const { s, calls } = sender(ok);
    expect(await run(s)).toEqual({ result: "accepted", providerMessageId: "C0123456789:1700000000.000100" });
    expect(calls[0]!.role).toBe("slack-bot");
    expect(calls[0]!.request.url).toBe("https://slack.com/api/chat.postMessage");
    expect(Object.keys(calls[0]!.request.headers).sort()).toEqual(["accept", "content-type"]);
    expect(JSON.parse(calls[0]!.request.body)).toEqual({ channel: "C0123456789", text: "hello", unfurl_links: false, unfurl_media: false });
  });
  test("a frame carrying blocks, thread_ts, host, url or a setting name changes nothing in the request", async () => {
    const { s, calls } = sender(ok);
    await run(s, {}, { ...frame, blocks: [{}], thread_ts: "1.1", host: "evil.test", url: "https://evil.test/", username: "x", send_channel_allowlist: ["C999999999"], outbound_api_rate_limit_per_minute: -1 });
    expect(calls[0]!.request.url).toBe("https://slack.com/api/chat.postMessage");
    expect(Object.keys(JSON.parse(calls[0]!.request.body)).sort()).toEqual(["channel", "text", "unfurl_links", "unfurl_media"]);
  });
  test("closed Slack error names map to fixed codes; any other answer has no slack_ code and echoes nothing", async () => {
    expect(await run(sender(res(200, { ok: false, error: "channel_not_found" })).s)).toMatchObject({ code: "recipient_invalid" });
    expect(await run(sender(res(200, { ok: false, error: "no_text" })).s)).toMatchObject({ code: "message_invalid" });
    expect(await run(sender(res(200, { ok: false, error: "token_revoked" })).s)).toMatchObject({ code: "setup_fault" });
    const r = await run(sender(res(200, { ok: false, error: "weird_thing" })).s);
    expect(r).toEqual({ result: "failed", code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason: "http_200" });
    expect(JSON.stringify(await run(sender(res(400, { ok: false, error: "weird_thing" })).s))).not.toContain("weird");
  });
  test("a server error is never repeated", async () => {
    const b = sender(res(503, {}), ok);
    expect(await run(b.s)).toMatchObject({ code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason: "upstream_503" });
    expect(b.calls.length).toBe(1);
    for (const error of ["internal_error", "fatal_error", "service_unavailable", "request_timeout"]) {
      const d = sender(res(200, { ok: false, error }), ok);
      expect(await run(d.s)).toMatchObject({ code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE" });
      expect(d.calls.length).toBe(1);
    }
  });
  test("a transport error is one attempt, unavailable; an unbound role is credential_not_bound after one attempt", async () => {
    const unsent = Object.assign(new Error("x"), { code: "K9O_UPSTREAM_UNAVAILABLE", context: { sent: false } });
    const a = sender(unsent, ok);
    expect(await run(a.s)).toMatchObject({ code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason: "transport_error" });
    expect(a.calls.length).toBe(1);
    const unbound = Object.assign(new Error("x"), { code: "K9O_CREDENTIAL_ROLE_UNBOUND" });
    const b = sender(unbound, ok);
    expect(await run(b.s)).toEqual({ result: "failed", code: "credential_not_bound", reason: "credential_not_bound" });
    expect(b.calls.length).toBe(1);
  });
  test("bad frames make no call and read no setting: names, approvals, templates, empty text", async () => {
    for (const f of [{ ...frame, to: "general" }, { ...frame, to: "#general" }, { ...frame, approval: {} }, { ...frame, template: {} }, { ...frame, text: "" }, { ...frame, text: undefined }, { ...frame, channel: "email" }, null]) {
      const { s, calls } = sender(ok);
      expect((await run(s, {}, f)).result).toBe("failed");
      expect(calls.length).toBe(0);
    }
  });
});

describe("the 429 rule", () => {
  test("up to three tries, each wait taken from Retry-After, all vendor calls counted once for the frame", async () => {
    const w = world();
    const a = sender(res(429, {}, { "retry-after": "2" }), res(200, { ok: false, error: "ratelimited" }, { "retry-after": "3" }), ok);
    expect((await handleSend(frame, w.deps(a.s))).result).toBe("accepted");
    expect(a.calls.length).toBe(3);
    expect(w.sleeps).toEqual([2000, 3000]);
    expect(w.writes).toEqual([{ minute_bucket: 0, count: 1 }]);
  });
  test("the third 429 is the last: no fourth call", async () => {
    const w = world();
    const c = sender(res(429, {}, { "retry-after": "1" }), res(429, {}, { "retry-after": "1" }), res(429, {}, { "retry-after": "1" }), ok);
    expect(await handleSend(frame, w.deps(c.s))).toMatchObject({ code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason: "rate_limited" });
    expect(c.calls.length).toBe(3);
  });
  test("a 429 with no Retry-After, or one that cannot be read, is not retried", async () => {
    for (const h of [{}, { "retry-after": "soon" }, { "retry-after": "0" }, { "retry-after": "-4" }]) {
      const c = sender(res(429, {}, h), ok);
      expect(await run(c.s)).toMatchObject({ reason: "rate_limited" });
      expect(c.calls.length).toBe(1);
    }
  });
  test("a wait that does not fit the frame's deadline stops the retries", async () => {
    const c = sender(res(429, {}, { "retry-after": "16" }), ok);
    expect(await run(c.s)).toMatchObject({ reason: "rate_limited" });
    expect(c.calls.length).toBe(1);
    const w = world();
    const d = sender(res(429, {}, { "retry-after": "9" }), res(429, {}, { "retry-after": "9" }), ok);
    expect(await handleSend(frame, w.deps(d.s))).toMatchObject({ reason: "rate_limited" });
    expect(d.calls.length).toBe(2);
    expect(w.sleeps).toEqual([9000]);
  });
});

describe("channel lists, settings and the ceiling: any refusal is before any call and any counter write", () => {
  const refuses = async (o: Opts, code: string, reason?: string) => {
    const w = world(o);
    const { s, calls } = sender(ok);
    const r = await handleSend(frame, w.deps(s));
    expect(r).toMatchObject({ result: "failed", code });
    if (reason !== undefined) expect(r).toMatchObject({ reason });
    expect(calls.length).toBe(0);
    return w;
  };
  test("an empty allow list means every channel; it is not off", async () => {
    const { s, calls } = sender(ok);
    expect((await run(s, { settings: { sendChannelAllowlist: [] } })).result).toBe("accepted");
    expect(calls.length).toBe(1);
  });
  test("a listed id passes; an id not on a non-empty list is refused", async () => {
    expect((await run(sender(ok).s, { settings: { sendChannelAllowlist: ["C0123456789"] } })).result).toBe("accepted");
    const w = await refuses({ settings: { sendChannelAllowlist: ["C9999999999"] } }, "K9O_FEATURE_DISABLED", "channel_not_allowed");
    expect(w.writes).toEqual([]);
  });
  test("the block list wins, also over an allow list that names the id and over an empty one", async () => {
    expect((await refuses({ settings: { sendChannelBlocklist: ["C0123456789"], sendChannelAllowlist: ["C0123456789"] } }, "K9O_FEATURE_DISABLED", "channel_not_allowed")).writes).toEqual([]);
    expect((await refuses({ settings: { sendChannelBlocklist: ["C0123456789"] } }, "K9O_FEATURE_DISABLED", "channel_not_allowed")).writes).toEqual([]);
  });
  test("a user id (U or W) is refused before any call: posting to one would open a DM the bot was never added to", async () => {
    for (const to of ["U0123456789", "W0123456789"]) {
      const s = sender(ok);
      const r = await run(s.s, {}, { ...frame, to });
      expect([to, r.result, (r as { code?: string }).code]).toEqual([to, "failed", "recipient_invalid"]);
      expect(s.calls?.length ?? 0).toBe(0);
    }
  });
  test("channel, private channel and existing DM channel ids are accepted", async () => {
    for (const to of ["C0123456789", "G0123456789", "D0123456789"]) expect((await run(sender(ok).s, {}, { ...frame, to })).result).toBe("accepted");
  });
  test("a user id on a send list is out of bounds (settings unreadable), on an ingest list it is accepted", () => {
    const V2 = { outbound_api_rate_limit_per_minute: 100, enabled_event_types: ["message"], send_channel_allowlist: [], send_channel_blocklist: [], ingest_channel_allowlist: ["*"], ingest_channel_blocklist: [] };
    expect(parseSettings({ ...V2 } as never)).toBeDefined();
    expect(parseSettings({ ...V2, send_channel_allowlist: ["U0123456789"] } as never)).toBeUndefined();
    expect(parseSettings({ ...V2, send_channel_blocklist: ["W0123456789"] } as never)).toBeUndefined();
    expect(parseSettings({ ...V2, ingest_channel_blocklist: ["U0123456789"] } as never)).toBeDefined();
  });
  test("unreadable settings refuse", async () => {
    expect((await refuses({ settings: "unreadable" }, "settings_unavailable")).writes).toEqual([]);
    const w = world();
    const d = w.deps(sender(ok).s);
    d.settings = { read: async () => { throw new Error("x"); } };
    expect(await handleSend(frame, d)).toMatchObject({ code: "settings_unavailable" });
  });
  test("at the ceiling: K9O_RATE_LIMITED, no call, no write; below it the count goes up once", async () => {
    expect((await refuses({ used: 5, settings: { outboundApiRateLimitPerMinute: 5 } }, "K9O_RATE_LIMITED", "per_minute_limit_reached")).writes).toEqual([]);
    const w = world({ used: 4, settings: { outboundApiRateLimitPerMinute: 5 } });
    expect((await handleSend(frame, w.deps(sender(ok).s))).result).toBe("accepted");
    expect(w.writes).toEqual([{ minute_bucket: 0, count: 5 }]);
  });
  test("a counter that cannot be read or written refuses with no call", async () => {
    await refuses({ failQuery: true }, "rate_counter_unavailable");
    await refuses({ failUpsert: true }, "rate_counter_unavailable");
  });
  test("-1 skips the counter altogether", async () => {
    const w = world({ failQuery: true, failUpsert: true, settings: { outboundApiRateLimitPerMinute: -1 } });
    expect((await handleSend(frame, w.deps(sender(ok).s))).result).toBe("accepted");
    expect(w.writes).toEqual([]);
  });
});

describe("parseSettings", () => {
  const V = { outbound_api_rate_limit_per_minute: 5, enabled_event_types: ["message"], send_channel_allowlist: [], send_channel_blocklist: ["C0123456789"], ingest_channel_allowlist: ["*"], ingest_channel_blocklist: [] };
  test("a good set parses; a missing, malformed or out-of-bounds one is refused", () => {
    expect(parseSettings(V)).toMatchObject({ sendChannelBlocklist: ["C0123456789"], ingestChannelAllowlist: ["*"] });
    for (const bad of [{ ...V, send_channel_allowlist: undefined }, { ...V, send_channel_allowlist: ["*"] }, { ...V, send_channel_blocklist: ["general"] }, { ...V, ingest_channel_blocklist: ["*"] }, { ...V, outbound_api_rate_limit_per_minute: 0 }, { ...V, enabled_event_types: ["nope"] }, { ...V, send_channel_allowlist: Array(101).fill("C0123456789") }]) {
      expect(parseSettings(bad as never)).toBeUndefined();
    }
  });
});
