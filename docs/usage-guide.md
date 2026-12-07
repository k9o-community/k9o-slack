# Slack usage guide

Tasks, in the order you do them, for integrators and operators. The calls are in the [API reference](api-reference.md); the placeholders are in the [README](README.md#8-placeholders).

## Contents

1. [Record your first Slack event](#1-record-your-first-slack-event)
2. [Follow one event from Slack to your tables](#2-follow-one-event-from-slack-to-your-tables)
3. [Send a chat message](#3-send-a-chat-message)
4. [Change what is recorded or sent](#4-change-what-is-recorded-or-sent)
5. [Read the workspace status](#5-read-the-workspace-status)
6. [Reconnect the workspace](#6-reconnect-the-workspace)
7. [Stop recording and remove data](#7-stop-recording-and-remove-data)

## 1. Record your first Slack event

**Goal**: see a Slack event written to a table, then have your workspace's events written to your project.

**Before you start**: the extension is enabled in the project; you have the project's webhook URL for it from the platform (`<gateway-url>` plus the declared path `/slack`).

**Steps**

1. In the Slack app's Events API settings, set the request URL to the webhook URL. The gateway answers Slack's `url_verification` handshake itself; the extension never receives it.
2. Subscribe to the events: `message`, `app_mention`, `reaction_added`, `reaction_removed`, `channel_created`, `channel_archive`, `channel_unarchive`, `member_joined_channel`, `member_left_channel`, `team_join`, `user_change` and `app_uninstalled`. Any other event type is stored in the ledger with `event_type` `unknown` and writes no other table.

A message delivery has the shape in `snippets/illustrative/message-event.json`. You do not send it; Slack does.

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```json
{
  "type": "event_callback",
  "event_id": "<event-id>",
  "team_id": "<team-id>",
  "api_app_id": "<app-id>",
  "event_time": 1767225600,
  "event": {
    "type": "message",
    "channel": "<channel-id>",
    "user": "<user-id>",
    "ts": "1767225600.000100",
    "text": "hello"
  }
}
```

**Check**: the project has a row in `slack_messages` with key (`team_id`, `channel_id`, `ts`) and one in `slack_events` with the `event_id`. Read the messages with the platform SDK.

`snippets/illustrative/read-messages.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

// Read the newest recorded messages from the table the extension fills.
const messages = await k9o.query<{ channel_id: string; ts: string; text: string }>(
  "SELECT channel_id, ts, text FROM slack_messages WHERE team_id = :team ORDER BY ts DESC LIMIT 10",
  { team: "<team-id>" },
);

for (const message of messages.data) {
  console.log(`${message.channel_id} ${message.ts} ${message.text}`);
}
```

`snippets/illustrative/read-messages.sh`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Read the newest recorded messages from the table the extension fills.
curl -X POST "<gateway-url>/@<project-slug>/query" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "sql": "SELECT channel_id, ts, text FROM slack_messages WHERE team_id = $1 ORDER BY ts DESC LIMIT 10",
  "params": [
    "<team-id>"
  ]
}'
```

**When it goes wrong**

- The gateway refuses a delivery with a bad signature or a timestamp older than 300 seconds, and the extension never sees it. Check the request URL and the signing secret in the Slack app.
- A body that is not a JSON object is acknowledged and ignored.
- Nothing appears: the event type or channel may be excluded by a setting. Read `slack_dropped_counts` (task 4).

**Next**: task 2.

## 2. Follow one event from Slack to your tables

**Goal**: know what arrives, where it is stored and what leaves.

A delivery arrives at `POST /slack`. The gateway checks its signature. The extension then:

1. Reads the install settings. If it cannot, it throws and the gateway retries; nothing is written.
2. Drops the event, counting it in `slack_dropped_counts`, when its type is not in `enabled_event_types` or its channel is refused by the ingest lists.
3. Looks up the `event_id` (the gateway's delivery id when the body has none) in `slack_events`. A repeat is acknowledged and changes nothing.
4. Writes the entity row for the type, then the ledger row last:
   - `message`, `app_mention`: `slack_messages`, one row per (`team_id`, `channel_id`, `ts`), with `thread_ts`, `text`, `subtype` and `is_bot`. No author.
   - `channel_created`, `channel_archive`, `channel_unarchive`: `slack_channels`, one row per (`team_id`, `channel_id`); `is_archived` is `true` after `channel_archive`.
   - `team_join`, `user_change`: `slack_users`, one row per (`team_id`, `user_id`), only when Slack returned an email; the email is stored trimmed and lower-cased.
   - Every delivery: `slack_events`, ids and types only.

Nothing leaves the platform for an event: the extension calls no Slack method when it receives one.

**Check**: read the table through the project's tables API; the extension adds no route for it. `slack_events` holds one row per `event_id`.

**When it goes wrong**

- A row is missing when its key part is empty (no channel id, no `ts`, no user id); the delivery is then ledgered only. A reaction, member join or leave, or `app_uninstalled` never has a row outside the ledger.
- A write fails: the delivery is retried and applies again. Entity rows are upserts on their keys, so the retry does not duplicate them.
- Two events about the same row arrive out of order: Slack does not order deliveries, and the later write wins.
- A `message` event with a `subtype` such as `message_changed` or `message_deleted` is stored as a row keyed by that event's own `channel` and `ts`. It does not edit or remove the original message.

**Next**: task 3.

## 3. Send a chat message

**Goal**: post a plain-text message to a Slack channel as the workspace's Slack app.

**Before you start**: the workspace's Slack app is connected in the Console (role `slack-bot`, scope `chat:write`), and the app is a member of the channel. A user id is not accepted as a recipient: use a channel, private channel or direct message channel id.

**Steps**

1. Send through the platform's messaging send on the `chat` channel. The platform hands the extension one frame per recipient. The shape is in `snippets/illustrative/chat-frame.json`.

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```json
{
  "kind": "messaging.send",
  "channel": "chat",
  "sendId": "<send-id>",
  "recipientIndex": 0,
  "to": "<channel-id>",
  "text": "Deploy finished."
}
```

2. The extension checks the recipient and text, reads the settings, applies the channel lists and the per-minute count, then makes one `chat.postMessage` call. The platform adds the token.
3. The result is `accepted` with `providerMessageId` `<channel id>:<message ts>`, or `failed` with a code and reason ([Errors](api-reference.md#7-errors)).

**Check**: the message is in the channel, and the result is `accepted`. The extension stores neither the recipient nor the text.

**When it goes wrong**

- `recipient_invalid` with `not_in_channel`: add the app to the channel.
- `K9O_FEATURE_DISABLED` with `channel_not_allowed`: the channel is blocked or not on the allowed list (task 4).
- `credential_not_bound` or `setup_fault`: reconnect the workspace (task 6).

**Next**: task 4.

## 4. Change what is recorded or sent

**Goal**: narrow or widen the events recorded and the channels messages go to.

**Before you start**: you are a project admin and can complete a fresh step-up. All six settings are protected.

**Steps**

1. Open the install settings of the extension.
2. Edit one of: **Channels messages may be sent to**, **Channels messages are never sent to**, **Slack messages per minute**, **Recorded event types**, **Channels whose events are recorded**, **Channels whose events are not recorded**. Ranges and defaults are in the README's [section 4](README.md#4-install-and-configure).
3. Save. The next call reads the new values.

**Check**: send to a blocked channel and expect `channel_not_allowed`; deliver an event of an excluded type and expect a count in `slack_dropped_counts` under `type:<event type>` (or `channel:<event type>` for a channel list), and no row elsewhere.

**When it goes wrong**

- A list entry is refused: it does not match the pattern in the README (for example a user id in a send list).
- Every call answers `settings_unavailable`: review and save the settings again.

**Next**: task 5.

## 5. Read the workspace status

**Goal**: see how many events a workspace has delivered.

**Before you start**: a role of `PROJECT_VIEWER` or higher, and the Slack team id.

**Steps**

1. Open the extension's Console page, or call the status read on the extension's handle, `k9o.extensions.get("slack")`. Each operation is called as `.<group>.<verb>(input)`, the name its `x-k9o-method` declares in `openapi.yaml` (the status read is `sync.status`). The input is one object holding each path parameter under its camelCase name as a string, the query parameters under `query` and the body fields under `body`, and no other key; the result holds the fields of its success answer. A handle method sends one request to the extension's declared route, with the caller's credential, and the gateway admits operator sessions only.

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

2. Read `total_events`, `per_event_type` and `last_event_ts`.

**Check**: `total_events` rises as events arrive. When `approximate` is `true`, the read reached 1000 rows, so the figures mean at least that many.

**When it goes wrong**: `400 invalid_request` means `installationId` is missing or blank. A workspace with no events answers 200 with `total_events` 0.

**Next**: task 6.

## 6. Reconnect the workspace

**Goal**: replace the Slack credential when the token is revoked or the app is reinstalled.

The extension holds no Slack token. The platform holds it under the role `slack-bot` and adds it to each send.

**Steps**

1. In the Console, open the extension's install page and connect the workspace's Slack app again. The permission asked for is `chat:write`.
2. Send a test message (task 3).

**Check**: a send is `accepted`. Event recording does not depend on this credential: the signing secret is held by the gateway.

**When it goes wrong**: `setup_fault` with `missing_scope` means the app lacks `chat:write`. `credential_not_bound` means no credential is bound to the install.

**Next**: task 7.

## 7. Stop recording and remove data

**Goal**: stop events arriving and decide what stays.

**Steps**

1. In the Slack app's Events API settings, remove the request URL or the subscriptions. To stop recording from the project side, remove types from **Recorded event types**; events of a removed type are acknowledged and counted, and nothing is stored.
2. Disable the extension in the project if you no longer want it to answer sends.

**Check**: `slack_events` receives no new rows.

**When it goes wrong**: rows stay after you stop. The extension deletes no row of its entity tables, and a deletion in Slack does not delete the stored row. `slack_users` holds the only personal data (email, names), keyed by the email Slack returned; remove those rows from your project's tables.
