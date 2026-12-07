import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";
import {
  extractUrlVerificationChallenge,
  extractMessageRow,
  extractChannelRow,
  extractUserRow,
  extractReactionRow,
  normaliseWebhook,
  type NormalisedEvent,
} from "../src/webhook.ts";
import { SLACK_ERROR_CODE, SlackExtensionError } from "../src/errors.ts";

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

describe("k9o-slack manifest", () => {
  test("slug is 'slack'", () => {
    expect(manifest.slug).toBe("slack");
  });

  test("attribution.built_by is 'kilimanjaro'", () => {
    expect(manifest.attribution?.built_by).toBe("Kilimanjaro");
    expect(manifest.attribution?.trailblazer).toBeUndefined();
  });

  test("declares schema with 4 entity tables and 2 counter tables (slack_workspaces and slack_sync_state, which nothing wrote, are dropped)", () => {
    expect(manifest.schema?.tables).toHaveLength(6);
    expect(manifest.schema?.tables).toContain("slack_events");
    expect(manifest.schema?.tables).not.toContain("slack_workspaces");
    expect(manifest.schema?.tables).not.toContain("slack_sync_state");
    expect((manifest.external_endpoints ?? []).map((e) => `${e.method} ${e.path}`)).toEqual(["GET /sync/status"]);
    expect(manifest.schema?.tables).toContain("slack_channels");
    expect(manifest.schema?.tables).toContain("slack_messages");
    expect(manifest.schema?.tables).toContain("slack_users");
  });

  test("declares webhook subscribe for message / app_mention / reaction / channel / member events", () => {
    const webhookPerm = manifest.permissions.find((p) => p.domain === "webhooks");
    expect(webhookPerm?.qualifier).toContain("slack.message.received");
    expect(webhookPerm?.qualifier).toContain("slack.app_mention.received");
    expect(webhookPerm?.qualifier).toContain("slack.reaction_added");
    expect(webhookPerm?.qualifier).toContain("slack.channel_created");
    expect(webhookPerm?.qualifier).toContain("slack.member_joined_channel");
    expect(webhookPerm?.qualifier).toContain("slack.app_uninstalled");
  });

  test("declares tables read, write and schema permissions, and no tables create grant", () => {
    const has = (a: string) => manifest.permissions.some((p) => p.domain === "tables" && p.action === a);
    expect(has("create")).toBe(false);
    expect(has("read")).toBe(true);
    expect(has("write")).toBe(true);
    expect(has("schema")).toBe(true);
  });

  test("pricing is not declared: Slack is free, and a free extension omits the pricing block (no consumption_reward, no flat $0)", () => {
    expect((manifest as unknown as { pricing?: unknown }).pricing).toBeUndefined();
    expect("pricing" in manifest).toBe(false);
    expect(JSON.stringify(manifest)).not.toContain("consumption_reward");
  });

  test("surfaces.console is declared with bundle + routes", () => {
    // Console surface declared here; detailed assertion in test/console.test.ts
    const consoleSurface = (manifest as Record<string, unknown>)["surfaces"] as Record<string, unknown>;
    expect(consoleSurface["console"]).not.toBeNull();
    expect(manifest.surfaces?.background_logic?.runtime_tier).toBe("wasm");
  });

  test("slack-v0 webhook_ingress declared (gateway verifies), no hooks", () => {
    const m = manifest as unknown as { webhook_ingress?: Record<string, unknown>[]; hooks?: unknown };
    expect(m.hooks).toBeUndefined();
    expect(m.webhook_ingress).toHaveLength(1);
    const ing = m.webhook_ingress![0]!;
    expect(ing["signature_scheme"]).toBe("slack-v0");
    expect(ing["signature_header"]).toBe("X-Slack-Signature");
    expect(ing["timestamp_header"]).toBe("X-Slack-Request-Timestamp");
    expect(ing["path"]).toBe("/slack");
    expect(typeof ing["signing_secret_ref"]).toBe("string");
    expect(ing["enabled"]).toBe(true);
  });

  test("listing makes no replay-protection claim", () => {
    expect(JSON.stringify(manifest.listing)).not.toMatch(/replay/i);
  });
});

describe("k9o-slack typed error envelope", () => {
  test("only the two codes a served path can name are defined", () => {
    expect(Object.values(SLACK_ERROR_CODE).sort()).toEqual(["SLACK_API_RATE_LIMITED", "SLACK_APP_UNINSTALLED"]);
  });
  test("SlackExtensionError carries code + httpStatus", () => {
    const err = new SlackExtensionError(SLACK_ERROR_CODE.APP_UNINSTALLED, "gone");
    expect(err.httpStatus).toBe(410);
    expect(new SlackExtensionError(SLACK_ERROR_CODE.API_RATE_LIMITED, "slow").httpStatus).toBe(503);
  });
});

// ---------------------------------------------------------------------------
// Webhook normalisation + entity extraction (unit)
// ---------------------------------------------------------------------------

describe("k9o-slack normaliseWebhook", () => {
  test("classifies event_callback envelope + inner message event", () => {
    const ev = normaliseWebhook({
      type: "event_callback",
      team_id: "T123",
      api_app_id: "A123",
      event_id: "Ev123",
      event_time: 1700000000,
      event: { type: "message", channel: "C111", user: "U222", text: "hi", ts: "1700000000.000100" },
    });
    expect(ev.envelopeType).toBe("event_callback");
    expect(ev.eventType).toBe("message");
    expect(ev.teamId).toBe("T123");
    expect(ev.eventId).toBe("Ev123");
  });

  test("classifies url_verification handshake (event left empty)", () => {
    const ev = normaliseWebhook({ type: "url_verification", challenge: "challenge-text" });
    expect(ev.envelopeType).toBe("url_verification");
    expect(ev.eventType).toBe("unknown");
  });

  test("extractUrlVerificationChallenge returns challenge value or null", () => {
    expect(extractUrlVerificationChallenge({ type: "url_verification", challenge: "abc123" })).toBe("abc123");
    expect(extractUrlVerificationChallenge({ type: "event_callback" })).toBeNull();
    expect(extractUrlVerificationChallenge({ type: "url_verification" })).toBeNull();
  });

  test("extractMessageRow returns row for message + app_mention; null for non-message", () => {
    const baseEv: NormalisedEvent = {
      envelopeType: "event_callback",
      eventType: "message",
      eventId: "Ev001",
      teamId: "T123",
      appId: "A123",
      eventTimeSeconds: 1700000000,
      event: {
        channel: "C111",
        user: "U222",
        ts: "1700000000.000100",
        thread_ts: "",
        text: "hello",
        subtype: "",
      },
      payload: {},
      receivedAtMs: 1700000005000,
    };
    const row = extractMessageRow(baseEv);
    expect(row?.channelId).toBe("C111");
    expect(row?.userId).toBe("U222");
    expect(row?.text).toBe("hello");
    expect(row?.isBot).toBe(false);

    const channelEv = { ...baseEv, eventType: "channel_created" as const };
    expect(extractMessageRow(channelEv)).toBeNull();
  });

  test("extractMessageRow detects bot_id presence as isBot=true", () => {
    const ev: NormalisedEvent = {
      envelopeType: "event_callback",
      eventType: "message",
      eventId: "Ev002",
      teamId: "T123",
      appId: "A123",
      eventTimeSeconds: 1700000000,
      event: { channel: "C111", user: "", ts: "1700000000.000200", text: "bot-msg", bot_id: "B999" },
      payload: {},
      receivedAtMs: 1700000005000,
    };
    expect(extractMessageRow(ev)?.isBot).toBe(true);
  });

  test("extractChannelRow handles channel_archive setting isArchived=true even if payload omits it", () => {
    const ev: NormalisedEvent = {
      envelopeType: "event_callback",
      eventType: "channel_archive",
      eventId: "Ev003",
      teamId: "T123",
      appId: "A123",
      eventTimeSeconds: 1700000000,
      event: { channel: { id: "C222", name: "general", is_private: false, created: 1690000000 } },
      payload: {},
      receivedAtMs: 1700000005000,
    };
    const row = extractChannelRow(ev);
    expect(row?.channelId).toBe("C222");
    expect(row?.isArchived).toBe(true);
  });

  test("extractUserRow pulls email from profile sub-object", () => {
    const ev: NormalisedEvent = {
      envelopeType: "event_callback",
      eventType: "team_join",
      eventId: "Ev004",
      teamId: "T123",
      appId: "A123",
      eventTimeSeconds: 1700000000,
      event: {
        user: {
          id: "U333",
          name: "alice",
          real_name: "Alice Adams",
          profile: { email: "alice@example.com" },
          is_bot: false,
          is_admin: true,
        },
      },
      payload: {},
      receivedAtMs: 1700000005000,
    };
    const row = extractUserRow(ev);
    expect(row?.userId).toBe("U333");
    expect(row?.email).toBe("alice@example.com");
    expect(row?.isAdmin).toBe(true);
  });

  test("extractReactionRow flips added=true/false on reaction_added vs reaction_removed", () => {
    const base: NormalisedEvent = {
      envelopeType: "event_callback",
      eventType: "reaction_added",
      eventId: "Ev005",
      teamId: "T123",
      appId: "A123",
      eventTimeSeconds: 1700000000,
      event: { user: "U222", reaction: "thumbsup", item: { channel: "C111", ts: "1700000000.000100" } },
      payload: {},
      receivedAtMs: 1700000005000,
    };
    expect(extractReactionRow(base)?.added).toBe(true);
    expect(extractReactionRow({ ...base, eventType: "reaction_removed" })?.added).toBe(false);
  });
});

// Console UI tests live in test/console.test.ts (separate file; React devDep required).
