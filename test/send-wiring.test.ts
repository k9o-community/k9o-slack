import { describe, expect, test } from "bun:test";
import { isPlatformSend, serveSend } from "../src/send-wiring.ts";
import { defaultSettingsFor, sendDepsFor } from "../function/wiring.ts";
import type { AuthenticatedSender, ChatDeps, ChatRequest } from "../src/chat-send.ts";
import type { InstallSettings } from "../src/settings.ts";

const to = "C0123456789";
const frame = { kind: "messaging.send", channel: "chat", sendId: "s1", recipientIndex: 0, to, text: "hi" };
const SETTINGS: InstallSettings = { outboundApiRateLimitPerMinute: -1, enabledEventTypes: [], sendChannelAllowlist: [], sendChannelBlocklist: [], ingestChannelAllowlist: ["*"], ingestChannelBlocklist: [] };

function recorder() {
  const calls: { role: string; request: ChatRequest }[] = [];
  const reads = { n: 0 };
  const s: AuthenticatedSender = {
    async send(role, request) {
      calls.push({ role, request });
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true, channel: to, ts: "1700000000.000100" }) };
    },
  };
  const deps: ChatDeps = { sender: s, settings: { read: async () => (reads.n++, SETTINGS) }, tables: { query: async () => ({ rows: [] }), upsert: async () => ({ rowCount: 1 }) } };
  return { deps, calls, reads };
}

describe("send wiring", () => {
  test("a platform dispatch sends on the slack-bot role", async () => {
    const { deps, calls } = recorder();
    const r = await serveSend({ payload: frame, context: { kind: "messaging.send", pluginToken: "t" } }, { depsFor: () => deps });
    expect(r.result).toBe("accepted");
    expect(calls.length).toBe(1);
    expect(calls[0]!.role).toBe("slack-bot");
  });
  test("a forged frame on any other context sends nothing and reads no setting", async () => {
    for (const context of [undefined, null, {}, { kind: "function" }, { kind: "mcp_tool" }, { kind: "bff" }, "messaging.send"]) {
      const { deps, calls, reads } = recorder();
      const r = await serveSend({ payload: frame, context }, { depsFor: () => deps });
      expect(r).toMatchObject({ result: "failed", code: "K9O_MESSAGING_PROVIDER_UNAVAILABLE", reason: "not_a_platform_dispatch" });
      expect(calls.length).toBe(0);
      expect(reads.n).toBe(0);
    }
    expect(isPlatformSend({ kind: "messaging.send" })).toBe(true);
  });
  test("a dependency that throws answers unavailable, never throws", async () => {
    const r = await serveSend({ payload: frame, context: { kind: "messaging.send" } }, { depsFor: () => { throw new Error("boom"); } });
    expect(r).toMatchObject({ result: "failed", reason: "send_error" });
  });

  // The settings read during a platform send uses that dispatch's plugin token, as k9o-sendgrid's send does: it goes to this
  // install's own config route with the token the dispatch context carries, and a setting the read cannot parse refuses the send.
  test("the dispatch's plugin token reads the install settings from the install's config route", async () => {
    const seen: { url: string; auth: string | undefined }[] = [];
    const values = { outbound_api_rate_limit_per_minute: -1, enabled_event_types: ["message"], send_channel_allowlist: [], send_channel_blocklist: [], ingest_channel_allowlist: ["*"], ingest_channel_blocklist: [] };
    const fetchFn = (async (url: string, init: { headers: Record<string, string> }) => (seen.push({ url, auth: init.headers["Authorization"] }), { status: 200, json: async () => ({ data: { values } }) })) as never;
    const ctx = { kind: "messaging.send", client: { baseUrl: "https://api.k9o.test/v2", projectSlug: "proj", pluginToken: "dispatch-token", extensionSlug: "slack" } };
    const client = { credentials: { send: async () => ({ status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify({ ok: true, channel: to, ts: "1700000000.000100" })) }) }, tables: { query: async () => ({ rows: [] }), upsert: async () => ({ rowCount: 1 }) } };
    const deps = sendDepsFor(client as never, ctx as never, defaultSettingsFor("slack", fetchFn));
    const r = await serveSend({ payload: frame, context: ctx }, { depsFor: () => deps });
    expect(r.result).toBe("accepted");
    expect(seen).toEqual([{ url: "https://api.k9o.test/v2/@proj/extensions/slack/config", auth: "Bearer dispatch-token" }]);
    const bad = sendDepsFor(client as never, ctx as never, defaultSettingsFor("slack", (async () => ({ status: 403, json: async () => ({}) })) as never));
    expect(await serveSend({ payload: frame, context: ctx }, { depsFor: () => bad })).toMatchObject({ result: "failed", code: "settings_unavailable" });
  });
});
