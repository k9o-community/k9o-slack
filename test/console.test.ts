/**
 * Console UI tests — route registration + critical component render paths.
 *
 * Bun test environment: no DOM (typeof window === "undefined").
 * Tests cover:
 *   - Exported component identity + type
 *   - CONSOLE_ROUTES_MAP keys matching manifest.surfaces.console.routes
 *   - _resolveRoute (Console route string -> view) and the host's route parsing / change notification
 *   - React.createElement smoke tests (VDOM only; no render)
 *   - WorkspaceSyncState / EventTypeStats type surface
 *   - Error code → HTTP status mapping for dashboard branch coverage
 *
 * Console surface contract.
 */

import { describe, expect, test } from "bun:test";
import React from "react";
import { manifest } from "../manifest.ts";
import {
  SyncStateDashboard,
  CONSOLE_ROUTES_MAP,
  _fmtMs,
  _fmtSlackTs,
  _resolveRoute,
  _needsSelection,
} from "../src/console.tsx";
import type { WorkspaceSyncState, EventTypeStats } from "../src/console.tsx";
import type { Host } from "../src/ui/host.ts";
import { createHost, applyTheme, parseRoute, ApiError } from "../src/ui/host.ts";
import { SLACK_ERROR_CODE, SlackExtensionError } from "../src/errors.ts";

// ---------------------------------------------------------------------------
// Route registration — CONSOLE_ROUTES_MAP keys match manifest declaration
// ---------------------------------------------------------------------------

describe("CONSOLE_ROUTES_MAP — route keys match manifest declaration", () => {
  test("the install route is not served by the iframe", () => {
    expect("/extensions-admin/slack/install" in CONSOLE_ROUTES_MAP).toBe(false);
  });

  test("sync state dashboard route is declared", () => {
    expect("/extensions-admin/slack/workspaces/:team_id/state" in CONSOLE_ROUTES_MAP).toBe(true);
  });

  test("route map has exactly 1 route", () => {
    expect(Object.keys(CONSOLE_ROUTES_MAP)).toHaveLength(1);
  });

  test("sync state route maps to SyncStateDashboard component", () => {
    expect(CONSOLE_ROUTES_MAP["/extensions-admin/slack/workspaces/:team_id/state"]).toBe(SyncStateDashboard);
  });
});

// ---------------------------------------------------------------------------
// Manifest console surface declaration
// ---------------------------------------------------------------------------

describe("manifest.surfaces.console — declaration", () => {
  test("manifest declares console surface (not null)", () => {
    const surfaces = (manifest as Record<string, unknown>)["surfaces"] as Record<string, unknown>;
    expect(surfaces["console"]).not.toBeNull();
  });

  test("manifest declares the iframe page", () => {
    const surfaces = (manifest as Record<string, unknown>)["surfaces"] as Record<string, unknown>;
    const consoleSurface = surfaces["console"] as Record<string, unknown>;
    expect(consoleSurface["iframe_path"]).toBe("iframe/console/index.html");
  });

  test("manifest declares console bundle path as ./dist/console.js", () => {
    const surfaces = (manifest as Record<string, unknown>)["surfaces"] as Record<string, unknown>;
    const consoleSurface = surfaces["console"] as Record<string, unknown>;
    expect(consoleSurface["bundle"]).toBe("./dist/console.js");
  });

  test("manifest still declares the install path (now served by the Console, not this iframe)", () => {
    const surfaces = (manifest as Record<string, unknown>)["surfaces"] as Record<string, unknown>;
    const consoleSurface = surfaces["console"] as Record<string, unknown>;
    const paths = consoleSurface["routes"] as string[];
    expect(paths).toContain("/extensions-admin/slack/install");
  });

  test("manifest console.routes includes sync-state dashboard path", () => {
    const surfaces = (manifest as Record<string, unknown>)["surfaces"] as Record<string, unknown>;
    const consoleSurface = surfaces["console"] as Record<string, unknown>;
    const paths = consoleSurface["routes"] as string[];
    expect(paths).toContain("/extensions-admin/slack/workspaces/:team_id/state");
  });
});

// ---------------------------------------------------------------------------
// Component exports
// ---------------------------------------------------------------------------

describe("Component exports", () => {
  test("SyncStateDashboard is a function component", () => {
    expect(typeof SyncStateDashboard).toBe("function");
  });
});

// ---------------------------------------------------------------------------
// React.createElement smoke tests (VDOM — no DOM render required)
// ---------------------------------------------------------------------------

const MOCK_HOST = {} as Host;
const MOCK_SEARCH = new URLSearchParams();
const MOCK_PARAMS: Record<string, string> = {};

describe("React.createElement smoke tests", () => {
  test("SyncStateDashboard createElement — teamId param", () => {
    const el = React.createElement(SyncStateDashboard, {
      host: MOCK_HOST,
      params: { team_id: "T123456" },
      searchParams: MOCK_SEARCH,
    });
    expect(el).toBeDefined();
    expect(el.type).toBe(SyncStateDashboard);
    expect(el.props.params["team_id"]).toBe("T123456");
  });
});

// ---------------------------------------------------------------------------
// WorkspaceSyncState type surface + EventTypeStats
// ---------------------------------------------------------------------------

test("WorkspaceSyncState type surface compiles correctly", () => {
  const state: WorkspaceSyncState = {
    team_id: "T123",
    team_name: "Acme Corp",
    total_events: 50,
    last_event_ts: "1700000000.000100",
    lag_events: 0,
    last_checked_ms: 1700000005000,
    per_event_type: [
      { event_type: "message", events_consumed: 42, last_event_at_ms: 1700000004000 } satisfies EventTypeStats,
      { event_type: "reaction_added", events_consumed: 8 } satisfies EventTypeStats,
    ],
    token_expires_at: 0,
  };
  expect(state.team_id).toBe("T123");
  expect(state.per_event_type).toHaveLength(2);
  expect(state.per_event_type[0]!.events_consumed).toBe(42);
});

// ---------------------------------------------------------------------------
// Dashboard HTTP status → error code mapping
//
// SyncStateDashboard branches on res.status values:
//   410 → SLACK_APP_UNINSTALLED
//   401 → K9O_UNAUTHORIZED (gateway-emitted; no extension code)
//   503 → SLACK_API_RATE_LIMITED (rate-limit banner)
// ---------------------------------------------------------------------------

describe("Dashboard HTTP-status → error-code alignment", () => {
  test("SLACK_APP_UNINSTALLED maps to HTTP 410 (dashboard 410 branch)", () => {
    const err = new SlackExtensionError(SLACK_ERROR_CODE.APP_UNINSTALLED, "workspace uninstalled");
    expect(err.httpStatus).toBe(410);
    expect(err.code).toBe("SLACK_APP_UNINSTALLED");
  });

  test("SLACK_API_RATE_LIMITED maps to HTTP 503 (dashboard 503 banner branch)", () => {
    const err = new SlackExtensionError(SLACK_ERROR_CODE.API_RATE_LIMITED, "rate limited");
    expect(err.httpStatus).toBe(503);
    expect(err.code).toBe("SLACK_API_RATE_LIMITED");
  });
});

// ---------------------------------------------------------------------------
// Iframe route choice + helpers + Console host bridge
// ---------------------------------------------------------------------------

describe("_resolveRoute — view from the Console's route", () => {
  test("the state route carries its team id", () => {
    expect(_resolveRoute("workspaces/T123/state")).toEqual({ view: "state", params: { team_id: "T123" } });
    expect(_resolveRoute("workspaces/T%2F2/state")).toEqual({ view: "state", params: { team_id: "T/2" } });
  });
  test("leading and trailing slashes are ignored", () => {
    expect(_resolveRoute("/workspaces/T123/state/")).toEqual({ view: "state", params: { team_id: "T123" } });
    expect(_resolveRoute("//workspaces/T123/state//").params).toEqual({ team_id: "T123" });
  });
  test("an absent, empty or unknown route is the dashboard without a workspace", () => {
    for (const r of [undefined, "", "/", "install", "workspaces/T1", "workspaces//state", "x/workspaces/T1/state", "workspaces/T1/state/more"]) {
      expect(_resolveRoute(r)).toEqual({ view: "state", params: {} });
    }
  });
  test("a malformed escape falls back to the raw segment", () => {
    expect(_resolveRoute("workspaces/%E0%A4%A/state").params).toEqual({ team_id: "%E0%A4%A" });
  });
});

describe("time formatting", () => {
  test("a missing time is a dash", () => {
    expect(_fmtMs(undefined)).toBe("—");
    expect(_fmtSlackTs(undefined)).toBe("—");
    expect(_fmtSlackTs("")).toBe("—");
  });
  test("a Slack ts is read as epoch seconds; a non-numeric one is shown as is", () => {
    expect(_fmtSlackTs("1700000000.000100")).toBe(new Date(1700000000000).toLocaleString());
    expect(_fmtSlackTs("abc")).toBe("abc");
  });
});

type Listener = (e: { source: unknown; origin: string; data: unknown }) => void;
function fakeWindow() {
  const listeners: Listener[] = [];
  const sent: { msg: any; origin: string }[] = [];
  const parent = { postMessage: (msg: unknown, origin: string) => sent.push({ msg, origin }) };
  const win = {
    parent,
    document: { documentElement: { classList: { add() {}, remove() {} }, style: { setProperty() {} } } },
    addEventListener: (_: string, l: Listener) => listeners.push(l),
    removeEventListener: () => {},
  };
  const deliver = (origin: string, data: unknown, source: unknown = parent) => listeners.forEach((l) => l({ source, origin, data }));
  return { win: win as unknown as Window, sent, deliver };
}

describe("createHost — Console bridge", () => {
  test("acks the context, pins the Console origin and sends nothing to '*'", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    await host.whenReady();
    expect(sent[0]).toEqual({ msg: { type: "k9o:ext:ack" }, origin: "https://console.example" });
    host.toast("success", "Done.");
    expect(sent[1]?.origin).toBe("https://console.example");
    expect(sent.every((s) => s.origin !== "*")).toBe(true);
  });

  test("an api call resolves with the host's answer and rejects with its error", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const ok = host.api("GET", "/sync/status?installationId=T1");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    expect(id.startsWith("slack-api_")).toBe(true);
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: { a: 1 } } });
    expect(await ok).toEqual({ status: 200, data: { a: 1 } });

    const bad = host.api("POST", "/sync/status?installationId=T1");
    const id2 = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id2, ok: false, status: 503, error: { code: "X", message: "down", context: { retryAfter: "14:32" } } } });
    await expect(bad).rejects.toMatchObject({ code: "X", status: 503, message: "down", context: { retryAfter: "14:32" } });
  });

  test("a reply from another origin or another window is ignored", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const p = host.api("GET", "/x");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    const reply = { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: {} } };
    deliver("https://evil.example", reply);
    deliver("https://console.example", reply, {});
    let settled = false;
    void p.then(() => (settled = true), () => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    host.dispose();
    await expect(p).rejects.toBeInstanceOf(ApiError);
  });

  test("refuses to call before the Console has answered", async () => {
    const { win } = fakeWindow();
    await expect(createHost(win).api("GET", "/x")).rejects.toMatchObject({ code: "API_NO_HOST" });
  });
});

describe("createHost — route from the context", () => {
  test("parseRoute accepts only strings", () => {
    expect(parseRoute("workspaces/T1/state")).toBe("workspaces/T1/state");
    for (const v of [undefined, null, 5, {}, ["a"]]) expect(parseRoute(v)).toBe("");
  });

  test("reads the route from the context and exposes it in whenReady", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    expect(host.route()).toBe("");
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "workspaces/T1/state" } });
    expect((await host.whenReady()).route).toBe("workspaces/T1/state");
    expect(host.route()).toBe("workspaces/T1/state");
  });

  test("an absent or non-string route is the empty route", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    expect((await host.whenReady()).route).toBe("");
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: 7 } });
    expect(host.route()).toBe("");
  });

  test("a later context that changes the route notifies subscribers; an unchanged one does not", () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: string[] = [];
    const off = host.onRoute((r) => seen.push(r));
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "a" } });
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "a" } });
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "workspaces/T2/state" } });
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    expect(seen).toEqual(["a", "workspaces/T2/state", ""]);
    off();
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "b" } });
    expect(seen).toHaveLength(3);
  });

  test("a context from another origin after pinning is ignored", () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "a" } });
    deliver("https://evil.example", { type: "k9o:host:context", payload: { route: "b" } });
    expect(host.route()).toBe("a");
  });
});

test("applyTheme writes only custom properties", () => {
  const set: Record<string, string> = {};
  const cls = new Set<string>();
  const root = { style: { setProperty: (k: string, v: string) => (set[k] = v) }, classList: { add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c) } } as unknown as HTMLElement;
  applyTheme(root, { tokens: { "--color-text-primary": "#fff", color: "red" }, theme: "dark" });
  expect(set).toEqual({ "--color-text-primary": "#fff" });
  expect(cls.has("dark")).toBe(true);
});

// ---------------------------------------------------------------------------
// No id: empty state, no API call
// ---------------------------------------------------------------------------

// @ts-expect-error react-dom/server ships no types here (only the client entry is declared in src/ui)
import { renderToStaticMarkup } from "react-dom/server";

describe("dashboard without a workspace id", () => {
  const countingHost = () => {
    const calls: unknown[][] = [];
    const host = { api: async (...a: unknown[]) => { calls.push(a); return { data: {} }; }, toast() {} } as unknown as Host;
    return { host, calls };
  };

  test("_needsSelection is true for an empty or missing id only", () => {
    expect(_needsSelection("")).toBe(true);
    expect(_needsSelection(undefined)).toBe(true);
    expect(_needsSelection("T01")).toBe(false);
  });

  test("an empty id shows the empty state, no actions, and issues no api() call", () => {
    const { host, calls } = countingHost();
    const html = renderToStaticMarkup(React.createElement(SyncStateDashboard, { host, params: {}, searchParams: MOCK_SEARCH }));
    expect(html).toContain("No workspace selected");
    expect(html).toContain("Open one from the Console to see its sync state.");
    expect(html).not.toContain("Rotate token");
    expect(html).not.toContain("Refresh");
    expect(calls).toHaveLength(0);
  });

  test("with an id the dashboard renders its page, not the empty state", () => {
    const { host } = countingHost();
    const html = renderToStaticMarkup(React.createElement(SyncStateDashboard, { host, params: { team_id: "T01" }, searchParams: MOCK_SEARCH }));
    expect(html).not.toContain("No workspace selected");
    expect(html).toContain("T01");
  });
});

test("WorkspaceSyncState: the served shape (no name, lag or check time) type-checks and the empty state has an empty list", () => {
  const empty: WorkspaceSyncState = { team_id: "T1", last_event_ts: "", total_events: 0, per_event_type: [], count_cap: 1000, approximate: false };
  expect(empty.per_event_type).toHaveLength(0);
  expect(empty.team_name).toBeUndefined();
});
