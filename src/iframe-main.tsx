/** Entry of the Console iframe (index.html -> here): connects to the Console, then renders the view for the Console's route. */
import { createRoot } from "react-dom/client";
import { SyncStateDashboard, _resolveRoute } from "./console.tsx";
import { createHost } from "./ui/host.ts";
import "./ui/ui.css";

const host = createHost();
const el = document.getElementById("root");

if (el) {
  const root = createRoot(el);
  const show = (route: string): void => {
    const { params } = _resolveRoute(route);
    // Keyed by team so a route change to another workspace loads afresh.
    root.render(<SyncStateDashboard key={params["team_id"] ?? ""} host={host} params={params} searchParams={new URLSearchParams()} />);
  };
  // Render once the Console has sent its context: until then there is no origin to talk to. A later context with a new route re-renders.
  void host.whenReady().then(() => {
    show(host.route());
    host.onRoute(show);
  });
}
