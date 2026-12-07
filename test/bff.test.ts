import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";
import { COUNT_CAP, STATUS_PATH, makeBffHandlers } from "../src/bff.ts";
import type { IngestTables } from "../src/ingest.ts";
import { readFileSync } from "node:fs";

type Row = Record<string, unknown>;
const CTX = { client: { pluginToken: "tok_secret_value", baseUrl: "http://x", projectId: "p", projectSlug: "p" } } as never;

function stub(data: Record<string, Row[]>, ignoreFilter = false) {
  const writes: unknown[] = [];
  const tables: IngestTables = {
    async query(t, filter, opts) {
      const rows = (data[t] ?? []).filter((r) => ignoreFilter || Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      return { rows: rows.slice(0, opts?.limit ?? rows.length) };
    },
    async upsert(...a) {
      writes.push(a);
      return { rowCount: 1 };
    },
  };
  return { tables, writes };
}

const ev = (team: string, type: string, time: number, extra: Row = {}): Row => ({
  event_id: `E${Math.random()}`, envelope_type: "event_callback", event_type: type, team_id: team, app_id: "A1", event_time: time,
  payload: { text: "SECRET-MESSAGE-TEXT", token: "xoxb-SECRET" }, received_at: "2026-11-01T00:00:00Z", ...extra,
});

function setup(rows: Row[], ignoreFilter = false) {
  const s = stub({ slack_events: rows }, ignoreFilter);
  const h = makeBffHandlers({ tablesFor: () => s.tables });
  const req = (query: Record<string, string | string[]>) => ({ path: "", params: {}, method: "GET", query, headers: {}, body: null }) as never;
  return { ...s, h, req };
}

describe("GET /sync/status", () => {
  test("a fresh install with no rows is 200 with zeros and an empty list, never 404", async () => {
    const { h, req } = setup([]);
    const r = await h.status(req({ installationId: "T1" }), CTX);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ team_id: "T1", last_event_ts: "", total_events: 0, per_event_type: [], count_cap: COUNT_CAP, approximate: false });
  });

  test("counts per event type and the last event time come from the rows of that workspace", async () => {
    const { h, req, writes } = setup([
      ev("T1", "message", 1700000000), ev("T1", "message", 1700000100), ev("T1", "reaction_added", 1700000050),
      ev("T2", "message", 1800000000),
    ]);
    const r = await h.status(req({ installationId: "T1" }), CTX);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      team_id: "T1",
      last_event_ts: "1700000100",
      total_events: 3,
      per_event_type: [
        { event_type: "message", events_consumed: 2, last_event_at_ms: 1700000100000 },
        { event_type: "reaction_added", events_consumed: 1, last_event_at_ms: 1700000050000 },
      ],
      count_cap: COUNT_CAP,
      approximate: false,
    });
    expect(writes).toHaveLength(0);
  });

  test("a gateway that ignores the filter does not add another workspace's rows", async () => {
    const { h, req } = setup([ev("T1", "message", 10), ev("T2", "message", 20)], true);
    const b = (await h.status(req({ installationId: "T1" }), CTX)).body as { total_events: number; last_event_ts: string };
    expect(b.total_events).toBe(1);
    expect(b.last_event_ts).toBe("10");
  });

  test("a missing, blank or empty installationId is 400 invalid_request", async () => {
    const { h, req } = setup([ev("T1", "message", 10)]);
    for (const q of [{}, { installationId: "" }, { installationId: "   " }, { installationId: [] as string[] }]) {
      const r = await h.status(req(q), CTX);
      expect(r.status).toBe(400);
      expect((r.body as { code: string }).code).toBe("invalid_request");
    }
  });

  test("counts stop at the cap and the response says so", async () => {
    const many = Array.from({ length: COUNT_CAP + 5 }, () => ev("T1", "message", 5));
    const { h, req } = setup(many);
    const b = (await h.status(req({ installationId: "T1" }), CTX)).body as { total_events: number; approximate: boolean; per_event_type: Row[] };
    expect(b.total_events).toBe(COUNT_CAP);
    expect(b.per_event_type[0]?.["events_consumed"]).toBe(COUNT_CAP);
    expect(b.approximate).toBe(true);
  });

  test("no field outside the allowlist: no payload, text, token, id or timestamp column", async () => {
    const { h, req } = setup([ev("T1", "message", 10, { extra_secret: "SECRET-EXTRA", user: "U1", text: "SECRET-TEXT" })]);
    const r = await h.status(req({ installationId: "T1" }), CTX);
    const b = r.body as Row;
    expect(Object.keys(b).sort()).toEqual(["approximate", "count_cap", "last_event_ts", "per_event_type", "team_id", "total_events"]);
    for (const e of b["per_event_type"] as Row[]) expect(Object.keys(e).sort()).toEqual(["event_type", "events_consumed", "last_event_at_ms"]);
    expect(JSON.stringify(r.body)).not.toMatch(/SECRET|xoxb|tok_secret|E0\./);
  });
});

describe("the status route is declared consistently", () => {
  test("manifest external endpoint, openapi path and handler path agree", () => {
    const eps = [...(manifest.external_endpoints ?? [])] as unknown as Array<{ method: string; path: string; auth: string; min_role: string }>;
    expect(eps).toHaveLength(1);
    expect(eps[0]).toMatchObject({ method: "GET", path: STATUS_PATH, auth: "operator-jwt", min_role: "PROJECT_VIEWER" });
    const openapi = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
    expect(openapi).toContain(`\n  ${STATUS_PATH}:\n    get:`);
  });

  test("the manifest grants tables read on _self and no other table access", () => {
    const tp = manifest.permissions.filter((p) => p.domain === "tables").map((p) => `${p.action}:${String(p.qualifier)}`).sort();
    expect(tp).toEqual(["read:_self", "schema:_self", "write:_self"]);
  });
});
