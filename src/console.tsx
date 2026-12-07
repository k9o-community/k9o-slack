/**
 * slack: Console UI, served as an iframe from the extension's static bundle (`iframe/console/index.html`).
 *
 * One view, chosen from the `route` the Console sends in its host context (the tail after /extensions/<slug>/):
 *   workspaces/:team_id/state         -> SyncStateDashboard  (Architect + Scout)
 * An empty or unknown route shows the same dashboard. Connecting and disconnecting Slack (the OAuth install) is the
 * Console's job, not this page's.
 *
 * The look is the Console's (src/ui: tokens, Button, Pill, Panel, Stat, EmptyState). Calls to this extension's
 * API go through the Console (`host.api`), which makes them as the operator; the iframe holds no token. Outcomes of an
 * action are Console toasts; what stays true on the page is shown in the page.
 */

import { useCallback, useEffect, useState, type FC } from "react";
import { ApiError, type Host } from "./ui/host.ts";
import { Button, EmptyState, Loading, Notice, PageHeader, Panel, Pill, Stat } from "./ui/kit.tsx";

export type ConsoleRouteProps = {
  host: Host;
  params: Record<string, string>;
  searchParams: URLSearchParams;
};

type ConsoleRouteMap = Record<string, FC<ConsoleRouteProps>>;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// Workspace sync state
//
// Statuses the dashboard handles from the state call:
//   410  the workspace uninstalled the app (SLACK_APP_UNINSTALLED)
//   401  the token is invalid or revoked
//   503  Slack is rate-limiting; data already on the page is kept
// ---------------------------------------------------------------------------

type EventTypeStats = {
  event_type: string;
  events_consumed: number;
  last_event_at_ms?: number;
};

type WorkspaceSyncState = {
  team_id: string;
  last_event_ts: string; // unix seconds of the last recorded event, "" when there is none
  total_events: number; // events counted across all types
  per_event_type: EventTypeStats[];
  count_cap?: number; // the most rows one read returns
  approximate?: boolean; // true when the read reached count_cap: the figures mean "at least"
  // Not served (nothing stores them): team_name, lag_events, last_checked_ms, last_error, token_expires_at.
  team_name?: string;
  lag_events?: number;
  last_checked_ms?: number;
  last_error?: string;
  token_expires_at?: number;
};

type DashboardState =
  | { status: "loading" }
  | { status: "loaded"; data: WorkspaceSyncState; rateLimited?: { resetAt: string } }
  | { status: "uninstalled"; teamId: string }
  | { status: "unauthorized"; teamId: string }
  | { status: "error"; message: string };

export function _fmtMs(ms?: number): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString();
}

export function _fmtSlackTs(ts?: string): string {
  if (!ts) return "—";
  const epoch = parseFloat(ts);
  if (!epoch) return ts;
  return new Date(epoch * 1000).toLocaleString();
}

const num = (n: number): string => n.toLocaleString();

/** True when there is no workspace id to read: the dashboard then makes no API call and shows the empty state. */
export function _needsSelection(id: string | undefined): boolean {
  return !id;
}

const SyncStateDashboard: FC<ConsoleRouteProps> = ({ host, params }) => {
  const teamId = params["team_id"] ?? "";
  const [dash, setDash] = useState<DashboardState>({ status: "loading" });
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (_needsSelection(teamId)) return;
    setRefreshing(true);
    try {
      const r = await host.api<WorkspaceSyncState>("GET", `/sync/status?installationId=${encodeURIComponent(teamId)}`);
      const data = r.data;
      // A rate-limit notice from an earlier load stays until the page is reloaded, as before.
      setDash((prev) =>
        prev.status === "loaded" && prev.rateLimited ? { status: "loaded", data, rateLimited: prev.rateLimited } : { status: "loaded", data },
      );
    } catch (e) {
      if (e instanceof ApiError && e.status === 410) {
        setDash({ status: "uninstalled", teamId });
      } else if (e instanceof ApiError && e.status === 401) {
        setDash({ status: "unauthorized", teamId });
      } else if (e instanceof ApiError && e.status === 503) {
        const retry = (e.context as { retryAfter?: string } | undefined)?.retryAfter;
        const resetAt = String(retry ?? "unknown");
        setDash((prev) =>
          prev.status === "loaded"
            ? { ...prev, rateLimited: { resetAt } }
            : { status: "error", message: `Slack is rate-limiting requests. ${retry ? `Try again after ${retry}.` : "Try again shortly."}` },
        );
      } else {
        setDash({ status: "error", message: errorText(e) });
      }
    } finally {
      setRefreshing(false);
    }
  }, [host, teamId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (_needsSelection(teamId)) {
    return (
      <main className="k9o-page">
        <PageHeader title="Workspace state" />
        <EmptyState title="No workspace selected" description="Open one from the Console to see its sync state." />
      </main>
    );
  }

  return (
    <main className="k9o-page">
      <PageHeader
        title="Workspace state"
        sub={<>Team <code>{teamId}</code></>}
        actions={<Button variant="secondary" loading={refreshing} onClick={load}>Refresh</Button>}
      />

      {dash.status === "loading" && <Loading>Loading the workspace state…</Loading>}

      {dash.status === "uninstalled" && (
        <Notice variant="danger" title="This workspace removed the Slack app">
          Team <code>{dash.teamId}</code> uninstalled the app. The install record is kept for audit. Reconnect it from the Console.
        </Notice>
      )}

      {dash.status === "unauthorized" && (
        <Notice variant="warning" title="The Slack token is invalid or was revoked">
          The bot access token expired or the workspace revoked access. Reconnect it from the Console.
        </Notice>
      )}

      {dash.status === "error" && <Notice variant="danger" title="Couldn't load the workspace state">{dash.message}</Notice>}

      {dash.status === "loaded" && (
        <>
          {dash.rateLimited && (
            <Notice variant="warning" title="Slack is rate-limiting requests">
              Polling is paused. The limit resets at {dash.rateLimited.resetAt}.
            </Notice>
          )}
          {dash.data.last_error && <Notice variant="warning" title="Last sync error">{dash.data.last_error}</Notice>}

          {typeof dash.data.lag_events === "number" && dash.data.lag_events > 0 && (
            <div className="k9o-row"><Pill variant="warning">{num(dash.data.lag_events)} events behind</Pill></div>
          )}
          {dash.data.approximate && (
            <Notice variant="info" title="Counts are capped">
              Only the first {num(dash.data.count_cap ?? 0)} events are counted, so the figures below mean at least that many.
            </Notice>
          )}

          <div className="k9o-stats">
            {dash.data.team_name ? <Stat text label="Workspace" value={dash.data.team_name} /> : null}
            <Stat text label="Team ID" value={<code>{dash.data.team_id}</code>} />
            <Stat label="Events recorded" value={num(dash.data.total_events ?? 0)} />
            {dash.data.last_checked_ms ? <Stat text label="Last checked" value={_fmtMs(dash.data.last_checked_ms)} /> : null}
          </div>

          <Panel title="Events by type" description="Events consumed and the time of the last event, per Slack event type." flush>
            {(dash.data.per_event_type ?? []).length === 0 ? (
              <EmptyState title="No events yet" description="Events appear here once Slack delivers them. Check that the Slack Events API points at this project's endpoint." />
            ) : (
              <table className="k9o-table">
                <thead>
                  <tr>
                    <th scope="col">Event type</th>
                    <th scope="col" className="k9o-num">Events</th>
                    <th scope="col">Last event</th>
                  </tr>
                </thead>
                <tbody>
                  {(dash.data.per_event_type ?? []).map((row) => (
                    <tr key={row.event_type}>
                      <td className="k9o-primary"><code>{row.event_type}</code></td>
                      <td className="k9o-num">{num(row.events_consumed)}</td>
                      <td className="k9o-meta">{_fmtMs(row.last_event_at_ms)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>

          <Panel title="Sync cursor">
            <dl className="k9o-kv">
              <div>
                <dt>Last event time</dt>
                <dd>{_fmtSlackTs(dash.data.last_event_ts)}</dd>
              </div>
              <div>
                <dt>Raw cursor value</dt>
                <dd>{dash.data.last_event_ts ? <code>{dash.data.last_event_ts}</code> : "—"}</dd>
              </div>
            </dl>
          </Panel>
        </>
      )}
    </main>
  );
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export const CONSOLE_ROUTES_MAP: ConsoleRouteMap = {
  "/extensions-admin/slack/workspaces/:team_id/state": SyncStateDashboard,
};

/** The view for a Console route string (tail after /extensions/<slug>/; slashes at either end are ignored). Empty or unknown routes are the dashboard without a workspace. */
export function _resolveRoute(route: string | undefined): { view: "state"; params: Record<string, string> } {
  const clean = (route ?? "").replace(/^\/+|\/+$/g, "");
  const m = /^workspaces\/([^/]+)\/state$/.exec(clean);
  let teamId = "";
  if (m) {
    try { teamId = decodeURIComponent(m[1] ?? ""); } catch { teamId = m[1] ?? ""; }
  }
  return { view: "state", params: teamId ? { team_id: teamId } : {} };
}

export { SyncStateDashboard };
export type { WorkspaceSyncState, EventTypeStats };
