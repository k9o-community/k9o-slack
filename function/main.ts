/**
 * Packaged sandbox function for k9o-slack (R18 signed function image).
 *
 * Serves `context.kind === "webhook"` for the declared `webhook_ingress` path `/slack`, the Console
 * status route `GET /sync/status` (src/bff.ts) and the platform's chat send (function `host`). The gateway verifies
 * `X-Slack-Signature` before it enqueues the frame; this function holds no signing secret and
 * verifies nothing. The install's `enabled_event_types` and channel lists are read per delivery; a setting that
 * cannot be read throws, so the gateway retries and nothing is written. Any normal return acknowledges; a throw is retried from
 * the gateway outbox, which `ingestDelivery` is built for.
 *
 * url_verification: answered by the gateway itself and never enqueued; a function's return value is never the HTTP response.
 *
 * The registry client below is built from an inert boot context and does no
 * I/O; the plugin token is minted per dispatch and arrives on the frame, so
 * each delivery builds its own client from `ctx.client`.
 */
import { createExtensionClient, dispatchContextFromFrame, startInvokeServer } from "@k9o/extension-runtime";
import { ingestWithSettings } from "../src/ingest.ts";
import { serveSend } from "../src/send-wiring.ts";
import { registerBff } from "../src/bff.ts";
import { defaultSettingsFor, sendDepsFor } from "./wiring.ts";

const EXTENSION_SLUG = "slack";

const registry = createExtensionClient({
  context: { pluginToken: "boot-inert", baseUrl: "http://127.0.0.1:0", projectId: "boot", projectSlug: "boot" },
});

registry.webhookIngress.handle("/slack", async (delivery, ctx) => {
  const k9o = createExtensionClient({
    context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG },
  });
  const settings = defaultSettingsFor(EXTENSION_SLUG)(ctx as never);
  return ingestWithSettings(
    { deliveryId: delivery.deliveryId, body: delivery.body, json: delivery.json },
    k9o.tables,
    async () => settings.read().catch(() => undefined),
  );
});

// The Console page's `GET /sync/status`: counts read from the project's own slack_events table, no Slack call.
registerBff(registry.bff, EXTENSION_SLUG);

// The chat send frame reaches the function by name, and runs only for a dispatch context core minted as `messaging.send`.
// Everything is built per dispatch from that context: the credentials client (the `slack-bot` role), the tables and the
// install-settings read, which carries the dispatch's plugin token.
registry.functions.handle("host", async (req) =>
  serveSend(req, {
    depsFor: (context) => {
      const d = dispatchContextFromFrame(context);
      const k9o = createExtensionClient({ context: { ...d.client, extensionSlug: d.client.extensionSlug ?? EXTENSION_SLUG } });
      return sendDepsFor(k9o, d);
    },
  }),
);

startInvokeServer(registry.functions, {
  bff: registry.bff,
  hooks: registry.hooks,
  webhookIngress: registry.webhookIngress,
});
