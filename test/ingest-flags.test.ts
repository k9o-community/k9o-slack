/**
 * `enabled_event_types` and the ingest channel lists at the ingest: an event of an unlisted type, or in a refused channel, is
 * acknowledged and dropped, and the only write is an integer count per label. Settings that cannot be read throw before anything is
 * written, so the gateway retries.
 */
import { describe, expect, test } from "bun:test";
import { DROPPED_TABLE, ingestWithSettings, type IngestTables } from "../src/ingest.ts";
import { EVENT_TYPES, type InstallSettings } from "../src/settings.ts";
import { configSettingsReader } from "../function/config-reader.ts";

type Row = Record<string, unknown>;
function fakeTables() {
  const store = new Map<string, Row[]>();
  const writes: Array<{ table: string; row: Row }> = [];
  const tables: IngestTables = {
    async upsert(name, row, o) {
      writes.push({ table: name, row });
      const rows = store.get(name) ?? [];
      const key = o?.conflictTarget ?? [];
      const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] === row[k]));
      if (i >= 0) rows[i] = row;
      else rows.push(row);
      store.set(name, rows);
      return { rowCount: 1 };
    },
    async query(name, filter) {
      return { rows: (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v)) };
    },
  };
  return { tables, store, writes };
}

const S = (o: Partial<InstallSettings> = {}) => async (): Promise<InstallSettings> => ({
  outboundApiRateLimitPerMinute: 100, enabledEventTypes: [...EVENT_TYPES], sendChannelAllowlist: [], sendChannelBlocklist: [], ingestChannelAllowlist: ["*"], ingestChannelBlocklist: [], ...o,
});
const msg = (id: string, channel = "C0123456789", type = "message") => {
  const body = { type: "event_callback", team_id: "T1", api_app_id: "A1", event_id: id, event_time: 1700000000, event: { type, channel, user: "U1", text: "hi", ts: "1700000000.000100" } };
  return { deliveryId: "gw", body: JSON.stringify(body), json: body };
};

describe("ingestWithSettings", () => {
  test("a listed type in an allowed channel is ingested as before; nothing is counted", async () => {
    const { tables, store } = fakeTables();
    expect((await ingestWithSettings(msg("Ev1"), tables, S())).status).toBe("applied");
    expect(store.has("slack_events")).toBe(true);
    expect(store.has(DROPPED_TABLE)).toBe(false);
  });

  test("an unlisted type writes only an integer count under type:<type>", async () => {
    const { tables, store, writes } = fakeTables();
    const r = await ingestWithSettings(msg("Ev2"), tables, S({ enabledEventTypes: ["app_mention"] }));
    expect(r.status).toBe("ignored");
    expect(writes).toEqual([{ table: DROPPED_TABLE, row: { label: "type:message", count: 1 } }]);
    expect([...store.keys()]).toEqual([DROPPED_TABLE]);
  });

  test("the count is incremented across deliveries: one row per label, never a row per delivery", async () => {
    const { tables, store } = fakeTables();
    for (let i = 0; i < 3; i++) await ingestWithSettings(msg(`Ev3${i}`, `C00000000${i}0`), tables, S({ enabledEventTypes: [] }));
    expect(store.get(DROPPED_TABLE)).toEqual([{ label: "type:message", count: 3 }]);
  });

  test("an unknown or missing type counts under type:other: the body cannot create rows", async () => {
    const { tables, store } = fakeTables();
    for (const t of ["x1", "x2", "__proto__", ""]) await ingestWithSettings(msg(`Ev4${t}`, "C0123456789", t), tables, S());
    const empty = { deliveryId: "gw", body: "{}", json: {} };
    await ingestWithSettings(empty, tables, S());
    await ingestWithSettings({ deliveryId: "gw", body: JSON.stringify({ event: 5 }), json: { event: 5 } }, tables, S());
    expect(store.get(DROPPED_TABLE)).toEqual([{ label: "type:other", count: 6 }]);
  });

  test("a channel the block list names counts channel:<type>; no channel id is in any row", async () => {
    const { tables, store, writes } = fakeTables();
    const r = await ingestWithSettings(msg("Ev5", "C0BLOCKED01"), tables, S({ ingestChannelBlocklist: ["C0BLOCKED01"] }));
    expect(r.status).toBe("ignored");
    expect(store.get(DROPPED_TABLE)).toEqual([{ label: "channel:message", count: 1 }]);
    expect(JSON.stringify(writes)).not.toContain("C0BLOCKED01");
    expect([...store.keys()]).toEqual([DROPPED_TABLE]);
  });

  test("the allow list: * passes all, a listed id passes, another id and an empty list do not; the block list always wins", async () => {
    const ok = async (o: Partial<InstallSettings>, ch = "C0123456789") => (await ingestWithSettings(msg(`E${Math.random()}`, ch), fakeTables().tables, S(o))).status === "applied";
    expect(await ok({ ingestChannelAllowlist: ["*"] })).toBe(true);
    expect(await ok({ ingestChannelAllowlist: ["C0123456789"] })).toBe(true);
    expect(await ok({ ingestChannelAllowlist: ["C9999999999"] })).toBe(false);
    expect(await ok({ ingestChannelAllowlist: [] })).toBe(false);
    expect(await ok({ ingestChannelAllowlist: ["*"], ingestChannelBlocklist: ["C0123456789"] })).toBe(false);
  });

  test("a channel object (channel_created) is filtered by its id", async () => {
    const body = { type: "event_callback", team_id: "T1", event_id: "EvC", event: { type: "channel_created", channel: { id: "C0BLOCKED01", name: "x", created: 1 } } };
    const { tables, store } = fakeTables();
    await ingestWithSettings({ deliveryId: "g", body: JSON.stringify(body), json: body }, tables, S({ ingestChannelBlocklist: ["C0BLOCKED01"] }));
    expect(store.get(DROPPED_TABLE)).toEqual([{ label: "channel:channel_created", count: 1 }]);
  });

  test("an event with no channel id passes the channel filter", async () => {
    const body = { type: "event_callback", team_id: "T1", event_id: "EvT", event: { type: "team_join", user: { id: "U1", profile: { email: "a@b.co" } } } };
    const { tables, store } = fakeTables();
    const r = await ingestWithSettings({ deliveryId: "g", body: JSON.stringify(body), json: body }, tables, S({ ingestChannelAllowlist: [] }));
    expect(r.status).toBe("applied");
    expect(store.has(DROPPED_TABLE)).toBe(false);
  });

  test("settings that cannot be read throw before anything is written", async () => {
    const { tables, writes } = fakeTables();
    await expect(ingestWithSettings(msg("Ev6"), tables, async () => undefined)).rejects.toThrow(/settings_unavailable/);
    expect(writes).toEqual([]);
  });
});

describe("the settings read fails closed", () => {
  const ok = (values: Record<string, unknown>, extra: Record<string, unknown> = {}) => async () => ({ status: 200, json: async () => ({ data: { values, ...extra } }) });
  const client = { baseUrl: "https://x.test", projectSlug: "p", extensionSlug: "slack", pluginToken: "t" };
  const V = { outbound_api_rate_limit_per_minute: 5, enabled_event_types: ["message"], send_channel_allowlist: [], send_channel_blocklist: [], ingest_channel_allowlist: ["*"], ingest_channel_blocklist: [] };
  test("a good read, then needsReview, a non-200, a throw and a missing value are all refused", async () => {
    expect(await configSettingsReader(client, ok(V) as never).read()).toMatchObject({ enabledEventTypes: ["message"] });
    expect(await configSettingsReader(client, ok(V, { needsReview: true }) as never).read()).toBeUndefined();
    expect(await configSettingsReader(client, (async () => ({ status: 503, json: async () => ({}) })) as never).read()).toBeUndefined();
    expect(await configSettingsReader(client, (async () => { throw new Error("x"); }) as never).read()).toBeUndefined();
    expect(await configSettingsReader(client, ok({ ...V, send_channel_allowlist: undefined }) as never).read()).toBeUndefined();
  });
  test("the read goes to this install's config route only", async () => {
    const urls: string[] = [];
    await configSettingsReader(client, (async (u: string) => (urls.push(u), { status: 200, json: async () => ({ data: { values: V } }) })) as never).read();
    expect(urls).toEqual(["https://x.test/@p/extensions/slack/config"]);
  });
});
