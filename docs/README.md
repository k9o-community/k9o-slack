# Slack

Slack records Slack Events API deliveries (messages, mentions, reactions, channel and member events) in your project's own tables, and sends chat messages through the workspace's Slack app. It connects to Slack. The platform gateway verifies each delivery's signature before the extension sees it, and the platform adds the Slack token to each send, so the extension holds no Slack token.

## Contents

1. [Quick start](#1-quick-start)
2. [What it does and does not do](#2-what-it-does-and-does-not-do)
3. [Requirements](#3-requirements)
4. [Install and configure](#4-install-and-configure)
5. [Troubleshooting](#5-troubleshooting)
6. [What it stores and where it sends data](#6-what-it-stores-and-where-it-sends-data)
7. [Limits](#7-limits)
8. [Placeholders](#8-placeholders)
9. [Where to go next](#9-where-to-go-next)

## 1. Quick start

1. Check the [requirements](#3-requirements) and enable the extension in your project.
2. In the Slack app's Events API settings, set the request URL to the project's webhook URL for this extension, `<gateway-url>` plus the declared path `/slack`, and subscribe to the events in [section 2](#2-what-it-does-and-does-not-do). The full steps and every setting are in [section 4](#4-install-and-configure).
3. Install the client: `npm install @k9o/core`.
4. Read the workspace's event counts once Slack has delivered an event.

`snippets/illustrative/read-sync-status.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const slack = k9o.extensions.get("slack");

try {
  // Read the event counts of one Slack workspace.
  const status = await slack.sync.status({ query: { installationId: "<team-id>" } });

  // When `approximate` is true, the counts come from `count_cap` rows and mean "at least".
  console.log(`${status.total_events} events${status.approximate ? " or more" : ""}, last at ${status.last_event_ts || "none"}`);
  for (const type of status.per_event_type) {
    console.log(`${type.event_type}: ${type.events_consumed}`);
  }
} catch (error) {
  // A refused call, for example a missing installationId, rejects. A workspace with no events resolves with zeros.
  console.log(`Slack call refused: ${error instanceof Error ? error.message : error}`);
}
```

`snippets/illustrative/read-sync-status.sh`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Read the event counts of one Slack workspace.
curl -X GET "<gateway-url>/@<project-slug>/extensions/slack/api/sync/status?installationId=<team-id>" \
  -H "Authorization: Bearer <operator-token>"
```

The 200 response has this shape ([API reference](api-reference.md#2-routes-and-webhooks)):

```ts
type SyncStatus = {
  team_id: string;
  last_event_ts: string; // Unix seconds of the last recorded event; empty when there is none
  total_events: number;
  per_event_type: { event_type: string; events_consumed: number; last_event_at_ms?: number }[];
  count_cap: number;
  approximate: boolean; // true: the counts mean "at least"
};
```

A delivery writes `slack_messages`, `slack_channels` or `slack_users` for its event type, then the ledger row in `slack_events`; a repeat of an `event_id` is acknowledged and changes nothing. The [usage guide](usage-guide.md) and the [snippets](snippets/) cover the rest.

## 2. What it does and does not do

It does:

- Write `message` and `app_mention` events to `slack_messages`, `channel_created`, `channel_archive` and `channel_unarchive` events to `slack_channels`, and `team_join` and `user_change` events to `slack_users`.
- Write one row per delivery to the ledger `slack_events` (ids and types only). A repeat of an `event_id` is acknowledged and changes nothing.
- Send one plain-text chat message per call to a Slack channel, private channel or existing direct message channel, as the workspace's Slack app. The recipient and the text are not stored.
- Subscribe to 12 event types: `message`, `app_mention`, `reaction_added`, `reaction_removed`, `channel_created`, `channel_archive`, `channel_unarchive`, `member_joined_channel`, `member_left_channel`, `team_join`, `user_change` and `app_uninstalled`.

It does not:

- Install into a workspace. The workspace's Slack app is connected in the Console; no Slack token is requested, stored or refreshed by the extension.
- Call any Slack method except `chat.postMessage`. The Slack permission asked for is `chat:write` and nothing else.
- Keep a message's author. A message event carries only the author's Slack id and no email, so `slack_messages` stores none. A `team_join` or `user_change` user is stored only when Slack returned an email; a user without one is not stored.
- Store reactions in a table. `reaction_added` and `reaction_removed` are in the ledger only, as are `member_joined_channel`, `member_left_channel` and `app_uninstalled`.
- Delete a row when Slack deletes the message, channel or user, or apply `message_changed` and `message_deleted` edits to the original message (they are stored as separate rows).
- Order events. Slack does not order deliveries; the last write to a row wins.
- Send attachments, blocks, templates or approval messages. A chat send takes text only.

## 3. Requirements

| Need | Detail |
|---|---|
| Slack app | An app with an Events API subscription to the events you want. |
| Signing secret | Held by the platform gateway for the project. The extension never sees it. |
| Credential role | `slack-bot`, shape `oauth2_authorization_code`, issuer `slack`, scope `chat:write`. The workspace connects it in the Console; the platform adds the token to each send. |
| Grants | `webhooks.subscribe` for the 12 `slack.*` events in the manifest; `tables` read, write and schema on the extension's own tables; `egress` authenticated send on role `slack-bot`. |
| Role to read status | `PROJECT_VIEWER` or higher, for `GET /sync/status`. |
| Client | `@k9o/core`, which the Quick start example and the table read in the usage guide import. |
| Network | Outbound calls go to `slack.com`; see [section 6](#6-what-it-stores-and-where-it-sends-data). |

## 4. Install and configure

Enable the extension in the project and connect the workspace's Slack app in the Console. In Slack, point the Events API request URL at the project's webhook URL for this extension (declared path `/slack`) and subscribe to the events in [section 2](#2-what-it-does-and-does-not-do). The gateway's webhook URL for a project is not stated in the extension's files; take it from the platform.

Six settings, each protected (a change needs a fresh step-up). The function reads them on every call and refuses when it cannot read them.

| Setting (key) | Type | Default | Range | Effect |
|---|---|---|---|---|
| Channels messages may be sent to (`send_channel_allowlist`) | list of string | empty | up to 100 ids, each `C`, `G` or `D` plus 8 to 20 capital letters or digits | Messages go only to these ids. Empty allows every channel the app has been added to; it does not turn sending off. |
| Channels messages are never sent to (`send_channel_blocklist`) | list of string | empty | same as above | Always applies, also to an id on the allowed list. |
| Slack messages per minute (`outbound_api_rate_limit_per_minute`) | integer | 100 | 1 to 100000, or -1 for no limit | A message over the limit is refused without being sent. |
| Recorded event types (`enabled_event_types`) | list of string | all 12 | up to 12 of the types in [section 2](#2-what-it-does-and-does-not-do) | An event of any other type is acknowledged and counted, and nothing is stored. |
| Channels whose events are recorded (`ingest_channel_allowlist`) | list of string | `*` | up to 100 entries: `*` or an id starting `C`, `G`, `D`, `U` or `W` | Message and channel events are recorded only for these. `*` means every channel; empty records none. Events with no channel, such as `team_join`, are not held to this list. |
| Channels whose events are not recorded (`ingest_channel_blocklist`) | list of string | empty | up to 100 ids, same pattern as the id lists | Always applies. A refused event is counted by type only. |

Each entry is also in the [API reference](api-reference.md#5-settings).

## 5. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| No rows after Slack delivers | The request URL is wrong, the signature failed at the gateway, the event is not subscribed, or the type or channel is excluded by a setting. | Check the Slack app's delivery log and subscriptions, then `enabled_event_types` and the two ingest channel lists. Check `slack_dropped_counts`. |
| A reaction is not in a table | Reactions are ledgered only. | Read `slack_events`. |
| A user is not in `slack_users` | Slack returned no email for the user. | None; a user without an email is not stored. |
| A send answers `K9O_FEATURE_DISABLED`, reason `channel_not_allowed` | The channel is on the blocked list, or not on a non-empty allowed list. | Change the lists in the install settings. |
| A send answers `K9O_RATE_LIMITED` | The per-minute count is used up. | Raise `outbound_api_rate_limit_per_minute`, or wait for the next minute. |
| A send answers `credential_not_bound` | The workspace's Slack app is not connected. | Connect it in the Console. |
| A send answers `recipient_invalid` with `not_in_channel` | The app is not a member of the channel. | Add the app to the channel in Slack. |
| A send answers `setup_fault` | Slack refused the token or scope. | Reconnect the workspace in the Console and check the app has `chat:write`. |
| A send answers `settings_unavailable` | The install settings could not be read. | Open the install settings, review and save them. |

Every code and reason is in the [API reference](api-reference.md#7-errors).

## 6. What it stores and where it sends data

**Stores**, in six tables of your project. The extension deletes no row except the previous minute's row in `slack_rate_counters`:

- `slack_events`: event id, type, workspace, app, event time, and a reduced payload of ids. No token, signing secret or message body.
- `slack_messages`: message text, channel, thread. No author.
- `slack_channels`: channel id, name and flags.
- `slack_users`: names and email, only for a user Slack returned an email for. This is the only table with personal data.
- `slack_rate_counters` and `slack_dropped_counts`: integers only (sends per minute, and events dropped by label).

**Sends**: one `chat.postMessage` call per chat message, to `slack.com`, as plain text with link and media previews off. Allow `slack.com` if your deployment restricts outbound traffic. The platform adds the bot token to the call. The recipient and the text are not stored.

## 7. Limits

| Limit | Value |
|---|---|
| Replay window for a delivery's timestamp | 300 seconds, applied by the gateway |
| Duplicate check | by `event_id`, against the ledger, with no time limit |
| Chat message text | 1 to 40000 characters |
| Chat send attempts | 3, repeated only after a Slack rate limit that gives a wait time, and only while the total stays within 15 seconds |
| Chat messages per minute | 100 by default; 1 to 100000, or -1 for no limit |
| Channel ids per list setting | 100 |
| Rows a table read returns | 1000 |
| Rows counted by `GET /sync/status` | 1000 |

## 8. Placeholders

| Placeholder | Stands for | Where to find it |
|---|---|---|
| `<gateway-url>` | The gateway address of your deployment. | Your operator, or the Console's project page. |
| `<org-slug>`, `<project-slug>` | The slugs of your organization and project. | The Console, in the project settings. |
| `K9O_API_KEY` | The environment variable that holds your project API key. | Created by a project administrator in the Console. |
| `<team-id>` | The Slack workspace id (`T...`). | Slack, in the workspace details. |
| `<event-id>` | A Slack event id (`Ev...`). | The Slack delivery body. |
| `<app-id>` | The Slack app id (`A...`). | The Slack app's settings page. |
| `<channel-id>` | A Slack channel id (`C...`, `G...`, `D...`). | Slack, in the channel details. |
| `<user-id>` | A Slack user id (`U...`, `B...`). | Slack, in the member's profile. |
| `<send-id>` | The platform's id for one send. | The platform; the send frame carries it. |
| `<operator-token>` | The token of a project operator, sent as `Authorization: Bearer <operator-token>`. | Your operator, or the Console's project page. |

## 9. Where to go next

- [Usage guide](usage-guide.md): record events, follow one event to your tables, send a message, change settings, stop and remove data.
- [API reference](api-reference.md): every function, route, table, setting and error.
- [Snippets](snippets/): the illustrative shapes.
