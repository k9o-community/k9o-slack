/**
 * slack: BFF handler for the Console iframe: `GET /sync/status?installationId=<teamId>`.
 *
 * The handler calls no Slack API and touches no credential. It reads only the event ledger `slack_events` of the
 * project's own tables, for one workspace, and reports counts per event type and the time of the last event. The
 * response is built field by field from an allowlist: no payload, no message text, no user, no token. Query strings
 * are never logged.
 *
 * A workspace with no rows is a fresh install, not a missing one: the answer is 200 with zeros and an empty list.
 *
 * Counts are approximate by construction: `tables.query` has no count and returns at most 1000 rows, so the counts
 * are taken from the rows read, capped at `COUNT_CAP`. The response carries `count_cap` and `approximate` (true when
 * the read reached the cap), so a reader knows the figures then mean "at least".
 *
 * Absent by design: workspace name, backfill state and any sync error. Nothing in this extension stores them.
 */
import type { BffHandler, BffNamespace } from "@k9o/extension-runtime";
import { createExtensionClient } from "@k9o/extension-runtime";
import type { IngestTables } from "./ingest.ts";

export const STATUS_PATH = "/sync/status";

const EVENTS = "slack_events";
/** A read never returns more than this many rows. */
export const COUNT_CAP = 1000;

function reply(status: number, code: string, message: string) {
  return { status, body: { code, message } };
}

function firstQuery(v: string | string[] | undefined): string {
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" ? s.trim() : "";
}

function seconds(v: unknown): number | undefined {
  if (typeof v !== "string" && typeof v !== "number") return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export type EventTypeStatus = { event_type: string; events_consumed: number; last_event_at_ms?: number };
export type SyncStatus = {
  team_id: string;
  last_event_ts: string;
  total_events: number;
  per_event_type: EventTypeStatus[];
  count_cap: number;
  approximate: boolean;
};

/** Allowlisted status built from ledger rows; reads only `team_id`, `event_type` and `event_time` of each row. */
export function toSyncStatus(rows: Array<Record<string, unknown>>, teamId: string, approximate: boolean): SyncStatus {
  const byType = new Map<string, { n: number; last?: number }>();
  let total = 0;
  let last: number | undefined;
  for (const r of rows) {
    if (r["team_id"] !== teamId) continue;
    const type = typeof r["event_type"] === "string" ? r["event_type"] : "";
    if (type === "") continue;
    const t = seconds(r["event_time"]);
    const cur = byType.get(type) ?? { n: 0 };
    cur.n += 1;
    if (t !== undefined && (cur.last === undefined || t > cur.last)) cur.last = t;
    byType.set(type, cur);
    total += 1;
    if (t !== undefined && (last === undefined || t > last)) last = t;
  }
  const perEventTypeRows: EventTypeStatus[] = [...byType.entries()]
    .sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
    .map(([type, v]) => {
      const o: EventTypeStatus = { event_type: type, events_consumed: v.n };
      if (v.last !== undefined) o.last_event_at_ms = Math.floor(v.last * 1000);
      return o;
    });
  return {
    team_id: teamId,
    last_event_ts: last === undefined ? "" : String(last),
    total_events: total,
    per_event_type: perEventTypeRows,
    count_cap: COUNT_CAP,
    approximate,
  };
}

export type BffDeps = {
  /** Builds the tables client for one dispatch from its `ctx.client`. */
  tablesFor: (ctx: Parameters<BffHandler>[1]) => IngestTables;
};

export function makeBffHandlers(deps: BffDeps): { status: BffHandler } {
  const status: BffHandler = async (req, ctx) => {
    const id = firstQuery(req.query["installationId"]);
    if (id === "") return reply(400, "invalid_request", "installationId is required.");
    const { rows } = await deps.tablesFor(ctx).query(EVENTS, { team_id: id }, { limit: COUNT_CAP });
    return { status: 200, body: toSyncStatus(rows, id, rows.length >= COUNT_CAP) };
  };
  return { status };
}

/** Registers the Console BFF handler. The path is exactly the manifest's declared external endpoint. */
export function registerBff(bff: BffNamespace, extensionSlug: string): void {
  const { status } = makeBffHandlers({
    tablesFor: (ctx) =>
      createExtensionClient({
        context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? extensionSlug },
      }).tables,
  });
  bff.handle(STATUS_PATH, status);
}
