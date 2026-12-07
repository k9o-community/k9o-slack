import { describe, expect, test } from "bun:test";
import { ingestDelivery, ledgerPayload, rowWithKey, type IngestTables } from "../src/ingest.ts";

type Row = Record<string, unknown>;

/** In-memory `tables` honouring the conflict target, with an injectable failure. */
function fakeTables(opts: { failOn?: string } = {}) {
  const store = new Map<string, Row[]>();
  const calls: string[] = [];
  const tables: IngestTables = {
    async upsert(name, row, o) {
      calls.push(name);
      if (opts.failOn === name) throw new Error(`boom:${name}`);
      const rows = store.get(name) ?? [];
      const key = o?.conflictTarget ?? [];
      const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] === row[k]));
      if (i >= 0) rows[i] = row;
      else rows.push(row);
      store.set(name, rows);
      return { rowCount: 1 };
    },
    async query(name, filter) {
      calls.push(`query:${name}`);
      const rows = (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      return { rows };
    },
  };
  return { tables, store, calls };
}

const envelope = (eventId: string, inner: Record<string, unknown>) => ({
  type: "event_callback",
  event_id: eventId,
  team_id: "T1",
  api_app_id: "A1",
  event_time: 1700000000,
  event: inner,
});
const delivery = (obj: unknown, deliveryId = "d1") => ({ deliveryId, body: JSON.stringify(obj), json: obj });

const messageEvent = envelope("Ev1", {
  type: "message",
  channel: "C1",
  ts: "1700000000.000100",
  thread_ts: "1700000000.000001",
  user: "U1",
  text: "hello",
});

describe("ingestDelivery", () => {
  test("applies a message event: entity row then ledger row, ledger last", async () => {
    const { tables, store, calls } = fakeTables();
    const r = await ingestDelivery(delivery(messageEvent), tables, 1_700_000_100_000);
    expect(r).toEqual({
      status: "applied",
      eventId: "Ev1",
      eventType: "message",
      tablesWritten: ["slack_messages", "slack_events"],
    });
    expect(calls.filter((c) => !c.startsWith("query:"))).toEqual(["slack_messages", "slack_events"]);
    expect(store.get("slack_messages")?.[0]).toMatchObject({
      team_id: "T1",
      channel_id: "C1",
      ts: "1700000000.000100",
      thread_ts: "1700000000.000001",
      text: "hello",
      subtype: "",
      is_bot: false,
    });
    // A message event carries no email, so the row keeps no author column at all.
    expect(Object.keys(store.get("slack_messages")?.[0] ?? {})).not.toContain("user_id");
    expect(store.get("slack_events")?.[0]).toMatchObject({
      event_id: "Ev1",
      envelope_type: "event_callback",
      event_type: "message",
      team_id: "T1",
      app_id: "A1",
      event_time: 1700000000,
    });
  });

  test("channel and user events land in their own tables", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(
      delivery(envelope("Ev2", { type: "channel_created", channel: { id: "C2", name: "general", is_private: true, created: 5 } })),
      tables,
    );
    await ingestDelivery(delivery(envelope("Ev3", { type: "channel_archive", channel: { id: "C2", name: "general" } })), tables);
    await ingestDelivery(
      delivery(envelope("Ev4", { type: "team_join", user: { id: "U2", name: "alice", is_admin: true, profile: { real_name: "Alice A", email: "a@b.co" } } })),
      tables,
    );
    await ingestDelivery(delivery(envelope("Ev5", { type: "app_mention", channel: "C1", ts: "9.1", user: "U2", text: "hi", bot_id: "B1" })), tables);
    expect(store.get("slack_channels")?.length).toBe(1);
    expect(store.get("slack_channels")?.[0]).toMatchObject({
      team_id: "T1",
      channel_id: "C2",
      name: "general",
      is_private: false,
      is_archived: true,
      created_at_slack: 0,
    });
    expect(store.get("slack_users")?.[0]).toMatchObject({
      team_id: "T1",
      user_id: "U2",
      name: "alice",
      real_name: "Alice A",
      email: "a@b.co",
      is_admin: true,
      deleted: false,
    });
    expect(store.get("slack_messages")?.[0]).toMatchObject({ ts: "9.1", is_bot: true });
    expect(store.get("slack_events")?.length).toBe(4);
  });

  test("the same signed body twice has one effect (duplicate on the second)", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(delivery(messageEvent), tables);
    const second = await ingestDelivery(delivery(messageEvent, "d2-different-delivery-id"), tables);
    expect(second).toEqual({ status: "duplicate", eventId: "Ev1" });
    expect(store.get("slack_messages")?.length).toBe(1);
    expect(store.get("slack_events")?.length).toBe(1);
  });

  test("a failure on the ledger write leaves no ledger row, so the retry re-applies and completes", async () => {
    const failing = fakeTables({ failOn: "slack_events" });
    await expect(ingestDelivery(delivery(messageEvent), failing.tables)).rejects.toThrow("boom:slack_events");
    expect(failing.store.get("slack_events")).toBeUndefined();
    expect(failing.store.get("slack_messages")?.length).toBe(1);

    // retry against the same store with the failure cleared
    const retry = fakeTables();
    retry.store.set("slack_messages", failing.store.get("slack_messages") ?? []);
    const r = await ingestDelivery(delivery(messageEvent, "d-retry"), retry.tables);
    expect(r.status).toBe("applied");
    expect(retry.store.get("slack_messages")?.length).toBe(1);
    expect(retry.store.get("slack_events")?.length).toBe(1);
  });

  test("a user Slack gives no email for is not stored: no id, no name, no row", async () => {
    const { tables, store } = fakeTables();
    const r1 = await ingestDelivery(delivery(envelope("EvN1", { type: "team_join", user: { id: "U8", name: "carol", real_name: "Carol C" } })), tables);
    const r2 = await ingestDelivery(
      delivery(envelope("EvN2", { type: "user_change", user: { id: "U8", name: "carol", profile: { email: "  \t " } } }), "d-n2"),
      tables,
    );
    expect(store.get("slack_users")).toBeUndefined();
    expect(r1).toMatchObject({ status: "applied", tablesWritten: ["slack_events"] });
    expect(r2).toMatchObject({ status: "applied", tablesWritten: ["slack_events"] });
  });

  test("slack_users.email is stored trimmed and lower-cased, on team_join and on user_change", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(
      delivery(envelope("EvE1", { type: "team_join", user: { id: "U7", name: "bob", profile: { email: "  Bob.Smith@Example.COM \t" } } })),
      tables,
    );
    expect(store.get("slack_users")?.[0]?.["email"]).toBe("bob.smith@example.com");
    await ingestDelivery(
      delivery(envelope("EvE2", { type: "user_change", user: { id: "U7", name: "bob", profile: { email: " BOB.Smith@Example.com " } } }), "d-e2"),
      tables,
    );
    expect(store.get("slack_users")?.length).toBe(1);
    expect(store.get("slack_users")?.[0]?.["email"]).toBe("bob.smith@example.com");
  });

  test("an unknown event type is ledgered with no entity row", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestDelivery(delivery(envelope("EvU", { type: "some_future_event", foo: 1 })), tables);
    expect(r).toMatchObject({ status: "applied", eventType: "unknown", tablesWritten: ["slack_events"] });
    expect(store.get("slack_messages")).toBeUndefined();
    expect(store.get("slack_channels")).toBeUndefined();
    expect(store.get("slack_users")).toBeUndefined();
    expect(store.get("slack_events")?.[0]).toMatchObject({ event_id: "EvU", event_type: "unknown" });
  });

  test("a reaction is ledgered only (no reactions table in this schema)", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestDelivery(
      delivery(envelope("EvR", { type: "reaction_added", user: "U1", reaction: "thumbsup", item: { channel: "C1", ts: "1.2" } })),
      tables,
    );
    expect(r).toMatchObject({ status: "applied", tablesWritten: ["slack_events"] });
    expect(store.get("slack_messages")).toBeUndefined();
  });

  test("a url_verification that reaches the function is ignored: no echo, no table access", async () => {
    const { tables, calls } = fakeTables();
    const r = await ingestDelivery(delivery({ type: "url_verification", challenge: "abc123" }), tables);
    expect(r).toEqual({ status: "ignored", reason: "url_verification is answered by the gateway" });
    expect(JSON.stringify(r)).not.toContain("abc123");
    expect(calls).toEqual([]);
  });

  test("a body with no event_id falls back to the gateway deliveryId", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestDelivery(
      delivery({ type: "event_callback", team_id: "T1", event: { type: "message", channel: "C1", ts: "1.1", text: "x" } }, "dlv_fallback"),
      tables,
    );
    expect(r).toMatchObject({ status: "applied", eventId: "dlv_fallback" });
    expect(store.get("slack_events")?.[0]).toMatchObject({ event_id: "dlv_fallback" });
  });

  test("a signed body that is not a JSON object is acknowledged and ignored, never thrown", async () => {
    const { tables, calls } = fakeTables();
    expect(await ingestDelivery({ deliveryId: "d", body: "not json" }, tables)).toEqual({
      status: "ignored",
      reason: "body is not a JSON object",
    });
    expect(await ingestDelivery({ deliveryId: "d", body: "[1,2]", json: [1, 2] }, tables)).toMatchObject({ status: "ignored" });
    expect(await ingestDelivery({ deliveryId: "d", body: "null" }, tables)).toMatchObject({ status: "ignored" });
    expect(calls).toEqual([]);
  });

  test("a non-object inner event does not throw", async () => {
    const { tables } = fakeTables();
    const r = await ingestDelivery(delivery({ type: "event_callback", event_id: "EvX", team_id: "T1", event: "oops" }), tables);
    expect(r).toMatchObject({ status: "applied", eventType: "unknown" });
  });

  test("reads and writes no secret: only slack_* tables are touched", async () => {
    const { tables, calls } = fakeTables();
    await ingestDelivery(delivery(messageEvent), tables);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.replace("query:", "").startsWith("slack_"))).toBe(true);
  });
});

describe("ledger reduction", () => {
  const SECRET = "xoxb-DISTINCTIVE-SECRET-7731";
  const rich = {
    ...envelope("EvL", { type: "message", channel: "C9", ts: "1700000000.000900", user: "U1", text: SECRET, files: [{ id: "F1" }] }),
    token: SECRET,
    authorizations: [{ team_id: "T1", user_id: "U9", is_bot: true }],
  };

  test("ledger payload has exactly the allowed keys and none of the sensitive ones", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(delivery(rich), tables, 1_700_000_100_000);
    const payload = store.get("slack_events")?.[0]?.["payload"] as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(
      ["api_app_id", "channel", "event_id", "event_time", "event_type", "team_id", "ts", "type"].sort(),
    );
    expect(payload).toEqual({
      event_id: "EvL",
      type: "event_callback",
      event_type: "message",
      team_id: "T1",
      api_app_id: "A1",
      event_time: 1700000000,
      channel: "C9",
      ts: "1700000000.000900",
    });
    for (const k of ["text", "token", "authorizations", "files", "event"]) expect(k in payload).toBe(false);
  });

  test("a secret in token and text appears nowhere in the serialized ledger row (mutation control)", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(delivery(rich), tables, 1_700_000_100_000);
    const ledger = JSON.stringify(store.get("slack_events"));
    expect(ledger).not.toContain(SECRET);
    // the message body is still kept in slack_messages, as before
    expect(JSON.stringify(store.get("slack_messages"))).toContain(SECRET);
  });

  test("ledgerPayload coerces odd shapes to null and takes a channel object's id", () => {
    expect(
      ledgerPayload({ event_id: 5, type: {}, event_time: "x", event: { type: "channel_created", channel: { id: "C2", name: "n" }, ts: 3 } }),
    ).toEqual({
      event_id: null, type: null, event_type: "channel_created", team_id: null, api_app_id: null,
      event_time: null, channel: "C2", ts: null,
    });
    expect(ledgerPayload({ event: "bad" }).channel).toBeNull();
  });
});


describe("gateway that ignores the query filter", () => {
  function ignoringFilter() {
    const f = fakeTables();
    const real = f.tables.query.bind(f.tables);
    f.tables.query = async (name, _filter, o) => real(name, {}, o);
    return f;
  }

  test("a new event is applied, not reported duplicate, when query returns another event's row", async () => {
    const { tables, store } = ignoringFilter();
    store.set("slack_events", [{ event_id: "EvOther" }]);
    const r = await ingestDelivery(delivery(messageEvent), tables, 1_700_000_100_000);
    expect(r.status).toBe("applied");
    expect(store.get("slack_messages")?.length).toBe(1);
    expect(store.get("slack_events")?.some((x) => x.event_id === "Ev1")).toBe(true);
  });

  test("an already-ledgered event is duplicate when its key is among the returned rows", async () => {
    const { tables, store } = ignoringFilter();
    store.set("slack_events", [{ event_id: "EvOther" }, { event_id: "Ev1" }]);
    expect((await ingestDelivery(delivery(messageEvent), tables)).status).toBe("duplicate");
  });

  test("rowWithKey requires every filter column to match", () => {
    expect(rowWithKey([{ a: 1, b: 2 }], { a: 1, b: 3 })).toBeUndefined();
    expect(rowWithKey([{ a: 1, b: 2 }], { a: 1, b: 2 })).toEqual({ a: 1, b: 2 });
  });
});
