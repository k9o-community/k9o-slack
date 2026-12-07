/**
 * k9o-slack: Slack Events API receiver and chat sender.
 *
 * WASM runtime. Schema-owning (event ledger, three materialised entity tables, two counter tables). Console UI is an iframe
 * (surfaces.console.iframe_path).
 *
 * Surfaces:
 *   - Runtime API `/api/slack`: the Events API receiver (`/slack`) and the Console status route (`GET /sync/status`).
 *     OpenAPI spec at ./openapi.yaml.
 *   - Chat send: the platform's `messaging.send` frame reaches the function `host`, which makes one `chat.postMessage` call on
 *     the `slack-bot` role. Core holds the bot token and adds it; this extension holds none.
 *
 * Schema (k9o_<proj_id>_ext_slack):
 *   - slack_events: raw event ledger
 *   - slack_channels: materialised Channel entity
 *   - slack_messages: materialised Message entity
 *   - slack_users: materialised User (workspace member) entity
 *   - slack_rate_counters: chat sends counted in a minute, for `outbound_api_rate_limit_per_minute`
 *   - slack_dropped_counts: one integer per label for events acknowledged and dropped
 *
 * Settings: `install_config` (the Console shows them; the function reads them per call). Each one that guards a control is protected.
 * Error codes: SLACK_* prefix (the extension's error-code namespace).
 * webhook_ingress: slack-v0; the gateway verifies
 * the signature before dispatch. No hooks are declared.
 */

import type { Manifest } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";

// ---------------------------------------------------------------------------
// Local intersection types for fields the plugin-sdk Manifest type does not
// include (webhook_ingress).
// ---------------------------------------------------------------------------

type WebhookIngressDeclaration = {
  /** Canonical URL-grammar path for this inbound webhook surface. */
  readonly path: string;
  /** Signature scheme (closed set). */
  readonly signature_scheme: "slack-v0";
  /** Signature header name on inbound requests. */
  readonly signature_header: "X-Slack-Signature";
  /** Timestamp header read by the gateway's slack-v0 verifier. */
  readonly timestamp_header: "X-Slack-Request-Timestamp";
  /** Kibo enclave ref for the per-project signing secret. */
  readonly signing_secret_ref: string;
  /** Timestamp tolerance window in seconds the gateway applies (Slack default 300). */
  readonly replay_protection_window_secs: number;
  /** Per-project gating toggle. */
  readonly enabled: boolean;
};

type ConsoleSurfaceDeclaration = {
  /** Bundle path relative to extension root — declared in manifest; compiled via build:console script. */
  readonly bundle: string;
  /** Console route paths (the platform shape is string[]; per-persona gating is not stored by the gateway). */
  readonly routes: ReadonlyArray<string>;
  /** Console-framed iframe page inside the static bundle (`bun run build:iframe`). */
  readonly iframe_path?: string;
};

/**
 * SlackManifest — forward-ref intersection type for SDK fields pending native adoption.
 *
 * Adds:
 *   hooks.monitor
 *   webhook_ingress (slack-v0)
 *   surfaces.console (override) — local ConsoleSurfaceDeclaration (string[] routes, matching the SDK)
 */
type SlackManifest = Omit<Manifest, "hooks" | "surfaces"> & {
  readonly surfaces?: {
    console?: ConsoleSurfaceDeclaration | null;
    // `function` names the sandbox function that hosts the webhook frame.
    runtime_api?: { spec?: string; function?: string };
    background_logic?: {
      runtime_tier: "wasm" | "js" | "native";
      functions?: ReadonlyArray<{
        name: string;
        runtime: "bun";
        tier: "sandbox";
        entry_point: string;
        description: string;
      }>;
    };
  };
  readonly hooks?: {
    enable?: { url: string };
    purge?: { url: string };
    configure?: { url: string };
    activate?: { url: string };
    deactivate?: { url: string };
    data_export?: { url: string };
    // monitor: a GET URL.
    monitor?: { url: string };
  };
  readonly webhook_ingress?: ReadonlyArray<WebhookIngressDeclaration>;
};

type SlackProviderManifest = Omit<SlackManifest, "requires"> & {
  readonly requires: ReadonlyArray<{
    readonly role: string;
    readonly shape: "oauth2_authorization_code";
    readonly credential_source: "install";
    readonly issuer: "slack";
    readonly destination_hosts: readonly string[];
    readonly oauth: { readonly provider: "slack"; readonly scopes: readonly string[] };
  }>;
  readonly messaging_provider: { readonly channels: readonly ["chat"]; readonly send_function: string };
};

export const manifest: SlackProviderManifest = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "slack",
  name: "Slack",
  version: "1.3.4",
  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev"
  },
  description:
    "Receives Slack Events API deliveries (messages, mentions, reactions, channel and member events) and records them in your project's own tables. It also sends chat messages to a Slack channel, private channel or existing direct message channel through the connected workspace.",
  // The chat send: one `authenticated_send` to slack.com per recipient. Core holds the bot token and adds it to the request.
  messaging_provider: { channels: ["chat"], send_function: "host" },
  requires: [
    {
      role: "slack-bot",
      shape: "oauth2_authorization_code",
      credential_source: "install",
      issuer: "slack",
      destination_hosts: ["slack.com"],
      oauth: { provider: "slack", scopes: ["chat:write"] },
    },
  ],
  // The install's settings. Read per call from the install's own config route; a request never supplies one.
  // Each one guards a control, so each is protected: a change needs a fresh step-up.
  install_config: [
    {
      key: "send_channel_allowlist",
      label: "Channels messages may be sent to",
      description:
        "Slack channel, private channel and existing direct message channel ids (C, G or D; a user id is refused) that chat messages may be sent to, such as C0123456789. Leave empty to allow every channel the Slack app has been added to; an empty list does not turn sending off. When you list ids, messages go only to those. The app can post only where it is a member.",
      type: "list",
      default: [],
      max_items: 100,
      item_pattern: "^[CGD][A-Z0-9]{8,20}$",
      item_max_length: 21,
      protected: true,
    },
    {
      key: "send_channel_blocklist",
      label: "Channels messages are never sent to",
      description: "Slack ids that chat messages are never sent to. It always applies, also to an id on the allowed list.",
      type: "list",
      default: [],
      max_items: 100,
      item_pattern: "^[CGD][A-Z0-9]{8,20}$",
      item_max_length: 21,
      protected: true,
    },
    {
      key: "outbound_api_rate_limit_per_minute",
      label: "Slack messages per minute",
      description: "The most chat messages this install sends in one minute. A message over the limit is refused without being sent. -1 turns the limit off.",
      type: "integer",
      default: 100,
      min: 1,
      max: 100000,
      sentinels: [-1],
      protected: true,
    },
    {
      key: "enabled_event_types",
      label: "Recorded event types",
      description: "The Slack event types this extension records. An event of any other type is acknowledged and counted, and nothing is stored.",
      type: "list",
      default: ["message", "app_mention", "reaction_added", "reaction_removed", "channel_created", "channel_archive", "channel_unarchive", "member_joined_channel", "member_left_channel", "team_join", "user_change", "app_uninstalled"],
      values: ["message", "app_mention", "reaction_added", "reaction_removed", "channel_created", "channel_archive", "channel_unarchive", "member_joined_channel", "member_left_channel", "team_join", "user_change", "app_uninstalled"],
      value_labels: {
        message: "New messages",
        app_mention: "Mentions of the app",
        reaction_added: "Reactions added",
        reaction_removed: "Reactions removed",
        channel_created: "Channels created",
        channel_archive: "Channels archived",
        channel_unarchive: "Channels restored from the archive",
        member_joined_channel: "Members joining a channel",
        member_left_channel: "Members leaving a channel",
        team_join: "New workspace members",
        user_change: "Member profile changes",
        app_uninstalled: "App removed from the workspace",
      },
      max_items: 12,
      protected: true,
    },
    {
      key: "ingest_channel_allowlist",
      label: "Channels whose events are recorded",
      description: "Slack channel ids whose message and channel events are recorded. * means every channel. An empty list records none. Events with no channel, such as team_join, are not held to this list.",
      type: "list",
      default: ["*"],
      max_items: 100,
      item_pattern: "^(\\*|[CGDUW][A-Z0-9]{8,20})$",
      item_max_length: 21,
      protected: true,
    },
    {
      key: "ingest_channel_blocklist",
      label: "Channels whose events are not recorded",
      description: "Slack channel ids whose message and channel events are acknowledged and counted, and never stored. It always applies.",
      type: "list",
      default: [],
      max_items: 100,
      item_pattern: "^[CGDUW][A-Z0-9]{8,20}$",
      item_max_length: 21,
      protected: true,
    },
  ],
  permissions: [
    { domain: "egress", action: "authenticated_send", qualifier: ["slack-bot"] },
    {
      domain: "webhooks",
      action: "subscribe",
      qualifier: [
        "slack.message.received",
        "slack.app_mention.received",
        "slack.reaction_added",
        "slack.reaction_removed",
        "slack.channel_created",
        "slack.channel_archived",
        "slack.channel_unarchived",
        "slack.member_joined_channel",
        "slack.member_left_channel",
        "slack.team_join",
        "slack.user_change",
        "slack.app_uninstalled",
      ],
    },
    { domain: "tables", action: "read", qualifier: "_self" },
    { domain: "tables", action: "write", qualifier: "_self" },
    { domain: "tables", action: "schema", qualifier: "_self" },
  ],
  surfaces: {
    // Console UI, Admin mode.
    // Bundle compiled via: bun build src/console.tsx --target browser --outfile dist/console.js
    console: {
      bundle: "./dist/console.js",
      iframe_path: "iframe/console/index.html",
      routes: [
        // OAuth v2 install wizard (intended personas: architect)
        "/extensions-admin/slack/install",
        // Per-workspace sync-state dashboard (intended personas: architect, scout)
        "/extensions-admin/slack/workspaces/:team_id/state",
      ],
    },
    runtime_api: { spec: "./openapi.yaml", function: "host" },
    background_logic: {
      runtime_tier: "wasm",
      functions: [
        {
          name: "host",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "function/main.ts",
          description: "Hosts the verified Slack webhook frame; stateless, writes slack_* tables.",
        },
      ],
    },
  },
  schema: {
    tables: [
      "slack_events",
      "slack_channels",
      "slack_messages",
      "slack_users",
      "slack_rate_counters",
      "slack_dropped_counts",
    ],
    migrations: "./migrations/",
  },
  // Personal data, one entry per table. A Slack id is never a subject: `slack_users` is keyed by the email
  // Slack returns (stored trimmed and lower-cased by src/ingest.ts), and a person Slack gives no email for is not stored.
  // A message event carries no email, so `slack_messages` keeps no author.
  personal_data: [
    {
      table: "slack_events",
      no_personal_data: true,
      reviewed_columns: [
        { name: "payload", reason: "ledgerPayload keeps ids, event types, channel id and timestamps only; no user, text or envelope" },
      ],
    },
    { table: "slack_channels", no_personal_data: true },
    { table: "slack_messages", no_personal_data: true },
    {
      table: "slack_users",
      subject_kind: "contact",
      subject_column: "email",
      columns: [
        { name: "email", class: "contact" },
        { name: "user_id", class: "identifier" },
        { name: "name", class: "contact" },
        { name: "real_name", class: "contact" },
      ],
    },
    { table: "slack_rate_counters", no_personal_data: true },
    { table: "slack_dropped_counts", no_personal_data: true },
  ],
  external_endpoints: [
    {
      method: "GET",
      path: "/sync/status",
      auth: "operator-jwt",
      min_role: "PROJECT_VIEWER",
      description:
        "Event counts per type and the last event time for one workspace, read from the project's slack_events table (approximate, capped at 1000 rows). Makes no Slack call.",
    },
  ],
  // ---------------------------------------------------------------------------
  // Inbound webhook ingress (slack-v0)
  //
  // The gateway verifies X-Slack-Signature BEFORE dispatching to the extension.
  // The extension holds no signing secret and verifies nothing; handleWebhook
  // dedupes on the body's event_id. The secret is the gateway's signing_secret_ref.
  // Single path covers Events API + interactive components + slash commands.
  // ---------------------------------------------------------------------------
  webhook_ingress: [
    {
      path: "/slack",
      signature_scheme: "slack-v0",
      signature_header: "X-Slack-Signature",
      timestamp_header: "X-Slack-Request-Timestamp",
      signing_secret_ref: "kibo://webhook-secrets/slack",
      replay_protection_window_secs: 300,
      enabled: true,
    },
  ],
  attribution: {
    built_by: "Kilimanjaro",
  },
  listing: {
    tagline: "Slack events in your tables; send chat messages.",
    description: `**Slack Events API receiver and chat sender for Kilimanjaro.** Deliveries are recorded in your project's own tables; the platform gateway verifies each signature before the extension sees it. Events covered: \`message\`, \`app_mention\`, \`reaction_added\`, \`reaction_removed\`, channel-lifecycle and member events.

**Sending.** A chat message goes to one Slack channel, private channel or existing direct message channel per call, as plain text, as the workspace's Slack app and only where the app is a member. The Slack permission asked for is \`chat:write\` and nothing else. The recipient and the text are not stored. **Channels messages may be sent to** lists the ids allowed; leave it empty to allow every channel the app has been added to (an empty list does not turn sending off). **Channels messages are never sent to** always applies. **Slack messages per minute** (100 by default, -1 for no limit) refuses a message over the limit without sending it. A rate-limited call is tried again, up to three times, only when Slack says how long to wait and the wait fits.

**Recording.** **Recorded event types** lists what is recorded (all twelve by default); any other event is acknowledged and counted, and nothing is stored. Two channel lists hold message and channel events to the channels you choose; a refused event is counted by type only, with no channel id.

**Tables (6):** \`slack_events\` (ids and types only, no message bodies), \`slack_channels\`, \`slack_messages\` (text, no author), \`slack_users\` (names and email, only for a user Slack returned an email for), and two counter tables holding integers only.

**Deletions.** Deleting a message, channel or user in Slack does not delete the stored row in your project.`,
    categories_secondary: ["messaging", "collaboration", "productivity"],
    keywords: ["slack", "messaging", "events-api", "workspace", "collaboration"],
    documentation_url: "https://github.com/k9o-community/k9o-slack/docs/",
    // app_icon_url, banner_url and preview_urls are not declared: the validator requires an https:// URL and the
    // `/brand/extensions/slack/...` paths are not one. Declare them with the real asset host once it exists.
  },
};
