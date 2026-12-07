# Slack API reference

Every function, route, table, setting and error of Slack. For orientation, see the [README](README.md).

The extension serves the webhook ingress `POST /slack` and one operator route, `GET /sync/status`, which the Console page reads. The base URL of the routes is `<gateway-url>/@<project-slug>/extensions/slack/api`. The placeholders are in the [README](README.md#8-placeholders).

## Contents

1. [Functions](#1-functions)
2. [Routes and webhooks](#2-routes-and-webhooks)
3. [Tables](#3-tables)
4. [Schedules](#4-schedules)
5. [Settings](#5-settings)
6. [Events the extension writes](#6-events-the-extension-writes)
7. [Errors](#7-errors)

## 1. Functions

### `host`

One packaged function (Bun, sandbox tier, entry `function/main.ts`). It serves the webhook ingress path `/slack`, the status route `/sync/status` and the platform's chat send. It holds no state between calls and reads no secret. It declares no lifecycle hook (enable, configure, purge) and no health hook.

| | |
|---|---|
| Called by | the gateway (webhook delivery), an operator (status), the platform's messaging send (chat) |
| Needs | for a chat send, the `slack-bot` credential role bound to the install, and the plugin token of the dispatch |
| Idempotent | webhook: yes (see `POST /slack`). Chat send: no; a repeat posts the message again |
| Limits | a chat send is answered within 15 seconds; see the Limits section of the README |

**Input** (chat send): the send frame.

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `kind` | `"messaging.send"` | yes | | Fixed. |
| `channel` | `"chat"` | yes | | Fixed. |
| `sendId` | string | yes | | 1 to 128 characters from `A-Z a-z 0-9 . _ : ~ / -`. |
| `recipientIndex` | integer | yes | | The recipient's index within the send. |
| `to` | string | yes | | A Slack channel, private channel or direct message channel id: `C`, `G` or `D` plus 8 to 20 capital letters or digits. A user id is refused. |
| `text` | string | yes | | 1 to 40000 characters. |
| `approval`, `template` | any | no | | Refused when present (`approval_unsupported`, `message_invalid`). |

**Output** (chat send)

| Field | Type | Notes |
|---|---|---|
| `result` | `"accepted"` or `"failed"` | |
| `providerMessageId` | string | On `accepted`: `<channel id>:<message ts>` from Slack's answer. |
| `code`, `reason` | string | On `failed`: see [Errors](#7-errors). |

**Errors**: [chat send results](#7-errors).

**Example**: `snippets/illustrative/chat-frame.json`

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

## 2. Routes and webhooks

### `POST /slack` (webhook ingress)

Handle method: `webhooks.receive`

Receives a Slack Events API delivery and writes it to the project's tables.

| | |
|---|---|
| Called by | Slack, through the gateway |
| Needs | a valid `slack-v0` signature (`X-Slack-Signature`, `X-Slack-Request-Timestamp`), checked by the gateway within a 300-second window; the extension checks nothing |
| Idempotent | yes (key: `event_id` in the body; the gateway delivery id when the body has none; kept in `slack_events` without a time limit) |
| Limits | none set by the extension |

**Input**: the Slack envelope. Read fields: `type`, `event_id`, `team_id`, `api_app_id`, `event_time`, and in `event`: `type`, `channel`, `ts`, `thread_ts`, `user`, `text`, `subtype`, `bot_id`, `channel` object (`id`, `name`, `is_private`, `is_archived`, `created`) for channel events, `user` object (`id`, `name`, `real_name`, `is_bot`, `is_admin`, `deleted`, `profile.real_name`, `profile.email`) for user events.

**Output**: nothing a caller sees; any normal return acknowledges the delivery. The extension's result is one of:

| Result | When |
|---|---|
| `applied` | First delivery of the event. Lists `tablesWritten`; `slack_events` is always last. |
| `duplicate` | The `event_id` is already in `slack_events`. Nothing is written. |
| `ignored` | The body is not a JSON object, it is a `url_verification` (the gateway answers those), or it has neither `event_id` nor a delivery id. Nothing is written. |

An event writes the table for its type only when the key parts are not empty: `slack_messages` needs `team_id`, `channel` and `ts`; `slack_channels` needs `team_id` and the channel id; `slack_users` needs `team_id`, the user id and a non-empty email (a user without one is not stored).

| Event `type` | Table written besides `slack_events` |
|---|---|
| `message`, `app_mention` | `slack_messages` |
| `channel_created`, `channel_archive`, `channel_unarchive` | `slack_channels` |
| `team_join`, `user_change` | `slack_users` |
| `reaction_added`, `reaction_removed`, `member_joined_channel`, `member_left_channel`, `app_uninstalled`, any other | none |

**Errors**: a failed table write throws, and the gateway retries the delivery.

**Example**: `snippets/illustrative/message-event.json`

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

### `GET /sync/status?installationId=<teamId>`

Handle method: `sync.status`

Workspace status for the Console page. It reads the `slack_events` table and makes no Slack call.

| | |
|---|---|
| Called by | the Console page, as the signed-in operator |
| Needs | the `PROJECT_VIEWER` role; `installationId`, the Slack team id |
| Idempotent | yes (read only) |
| Limits | counts come from at most 1000 ledger rows |

**Output** (200): `team_id`, `last_event_ts` (unix seconds of the last event, empty when there is none), `total_events`, `per_event_type` (a list of `event_type`, `events_consumed` and, when known, `last_event_at_ms`), `count_cap` (1000) and `approximate` (true when the read reached the cap, so the figures mean at least that many). A workspace with no events answers 200 with `total_events` 0 and an empty list. The response holds no payload, message text, user or token.

**Errors**: `400 invalid_request` when `installationId` is missing or blank.

**Example**: `snippets/illustrative/read-sync-status.ts`

**Example, curl**: `snippets/illustrative/read-sync-status.sh`

The page shows no workspace name, last-check time or lag, because nothing in the extension stores them.

## 3. Tables

Six tables in your project, created by the migrations (`20260516000001_init` creates six; `20261116233000_personal_data_rulings` drops `slack_workspaces` and `slack_sync_state`, which nothing wrote, and the `user_id` column of `slack_messages`). Only the extension writes them.

| Table | Key | Columns |
|---|---|---|
| `slack_events` | `event_id` | `envelope_type`, `event_type`, `team_id`, `app_id` (text), `event_time` (bigint, Slack seconds), `payload` (JSON), `received_at` (timestamp, default now). Indexes: (`team_id`, `received_at` desc), (`event_type`, `received_at` desc). |
| `slack_channels` | `team_id`, `channel_id` | `name`, `is_private`, `is_archived`, `created_at_slack` (bigint), `last_event_at`. Index: (`team_id`, `is_archived`). |
| `slack_messages` | `team_id`, `channel_id`, `ts` | `thread_ts` (default empty), `text`, `subtype`, `is_bot`, `last_event_at`. Index: thread. No author column: a message event carries no email. |
| `slack_users` | `team_id`, `user_id` | `name`, `real_name`, `email`, `is_bot`, `is_admin`, `deleted`, `last_event_at`. Index: lower-cased email. A row is written only when Slack returned an email; it is stored trimmed and lower-cased. |
| `slack_rate_counters` | `minute_bucket` | `minute_bucket` (bigint, whole minutes since the epoch), `count` (integer, default 0, not null). One count per chat send frame; the previous minute's row is deleted on each send. |
| `slack_dropped_counts` | `label` | `label` (text), `count` (integer, default 0, not null). `type:<event type>` or `type:other` for a type not recorded, `channel:<event type>` for a channel the ingest lists refuse. No channel id or event id is kept. |

Column types of the entity tables are as in the migrations; the extension is the only writer. `slack_events.payload` holds `event_id`, `type`, `event_type`, `team_id`, `api_app_id`, `event_time`, `channel` and `ts`, each `null` when absent. The message text, files, authorizations and verification token are not kept there. The retention of the entity tables is none: no row is deleted. A read through the gateway returns at most 1,000 rows.

## 4. Schedules

None. The extension declares no cron expression and no background step.

## 5. Settings

Six settings, each protected. A change needs a fresh step-up, is made in the install settings by a project admin, and applies to the next call, because the function reads them on every call and refuses when it cannot read them.

| Setting | Type | Default | Range | Meaning |
|---|---|---|---|---|
| `send_channel_allowlist` | list of string | empty | up to 100 ids matching `^[CGD][A-Z0-9]{8,20}$` | Channel, private channel and existing direct message channel ids (C, G or D; a user id is refused) messages may be sent to. Empty means every channel the Slack app has been added to; it does not turn sending off. Up to 100 ids. |
| `send_channel_blocklist` | list of string | empty | same as above | Ids messages are never sent to. Always applies. |
| `outbound_api_rate_limit_per_minute` | integer | 100 | 1 to 100000, or -1 | Chat messages per minute, counted once per message. -1 turns the limit off. |
| `enabled_event_types` | list of string | all twelve | up to 12, from the twelve types | Event types that are recorded. Any other type is acknowledged and counted in `slack_dropped_counts` (`type:<type>`, `type:other`), and nothing is stored. |
| `ingest_channel_allowlist` | list of string | `*` | up to 100 of `*` or `^[CGDUW][A-Z0-9]{8,20}$` | Channel ids whose message and channel events are recorded; `*` means every channel; empty records none. |
| `ingest_channel_blocklist` | list of string | empty | up to 100 ids matching `^[CGDUW][A-Z0-9]{8,20}$` | Channel ids whose events are never recorded. A refused event is counted as `channel:<type>`. |

A delivery whose body is not a JSON object is acknowledged and ignored.

## 6. Events the extension writes

It writes no audit events and triggers no workflow. The manifest's `webhooks.subscribe` permission names 12 events (`slack.message.received`, `slack.app_mention.received`, `slack.reaction_added`, `slack.reaction_removed`, `slack.channel_created`, `slack.channel_archived`, `slack.channel_unarchived`, `slack.member_joined_channel`, `slack.member_left_channel`, `slack.team_join`, `slack.user_change`, `slack.app_uninstalled`); the code emits none of them.

## 7. Errors

The webhook and status routes return no extension-specific code. The extension defines `SLACK_API_RATE_LIMITED` (503) and `SLACK_APP_UNINSTALLED` (410) in its source, and no served route returns them.

**Route errors**

| Code | Status | When | What to do |
|---|---|---|---|
| `invalid_request` | 400 | `GET /sync/status` without a non-blank `installationId`. | Pass the Slack team id. |
| `K9O_UNAUTHORIZED` | 401 | No valid operator token (gateway). | Sign in. |
| `K9O_FORBIDDEN` | 403 | The caller lacks `PROJECT_VIEWER` (gateway). | Ask for the role. |
| `K9O_WEBHOOK_SIGNATURE_INVALID` | set by the gateway | The `slack-v0` signature or the 300-second timestamp window failed (gateway; the extension never sees the delivery). | Check the signing secret and the request URL in the Slack app. |

A failed table write on `POST /slack` is not answered with a code: the function throws and the gateway retries the delivery. A retry can succeed.

**Chat send results.** A send ends in `accepted`, or `failed` with a code and a reason. Slack's own error text is passed on only for the reasons listed. A retry can succeed only where the table says so.

| Code | Reasons | Meaning | Retry |
|---|---|---|---|
| `K9O_FEATURE_DISABLED` | `channel_not_allowed` | The channel is blocked or not on a non-empty allowed list. Nothing was sent. | After changing the lists. |
| `K9O_RATE_LIMITED` | `per_minute_limit_reached` | The per-minute count is used up. Nothing was sent. | In the next minute. |
| `rate_counter_unavailable` | `rate_counter_unavailable` | The counter could not be read or written; the send is refused. | Yes. |
| `settings_unavailable` | `settings_unavailable` | The install settings could not be read. | After saving the settings. |
| `credential_not_bound` | `credential_not_bound` | No `slack-bot` credential is bound to the install. | After connecting the workspace. |
| `recipient_invalid` | `not_a_slack_id`, `channel_not_found`, `is_archived`, `not_in_channel`, `user_not_found`, `cannot_dm_bot`, `restricted_action`, `user_disabled`, `channel_not_found_or_not_visible` | `to` is not a channel id, or Slack refused the recipient. | After fixing the recipient or adding the app to the channel. |
| `message_invalid` | `text_missing_or_too_long`, `msg_too_long`, `no_text`, `too_many_attachments`, `invalid_blocks`, or the note that this provider takes no template | The text is empty or over 40000 characters, a template was sent, or Slack refused the message. | After fixing the message. |
| `approval_unsupported` | `this provider sends text only` | The frame carries an approval. | No. |
| `setup_fault` | `invalid_auth`, `not_authed`, `token_revoked`, `token_expired`, `account_inactive`, `missing_scope`, `no_permission`, `org_login_required`, `ekm_access_denied`, `team_access_not_granted`, `access_denied`, `invalid_arguments_scope`, or `http_401` or `http_403` | Slack refused the token or its scope. | After reconnecting the workspace. |
| `K9O_MESSAGING_PROVIDER_UNAVAILABLE` | `frame_malformed`, `transport_error`, `answer_unreadable`, `upstream_<status>` (5xx), `upstream_error`, `rate_limited`, `attempts_exhausted`, `http_<status>` | The frame is malformed, or the send did not complete. A 5xx, a transport failure or a server-side Slack error is never repeated, because the message may have been posted. `rate_limited` means Slack limited the send and gave no wait time that fits the 15-second budget, or 3 attempts were used. | `rate_limited`: yes. Others: only if a duplicate message is acceptable. |
