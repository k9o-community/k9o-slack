-- k9o-slack — initial schema (6 tables).
--
-- All tables live in the per-project extension schema k9o_<proj_id>_ext_slack
-- (declared by the platform applicator from manifest.schema.tables; this
-- migration creates them without the schema prefix — the applicator wraps
-- the migration with SET search_path).
--
-- Raw event ledger + 4 materialised entity tables + per-workspace sync state.

CREATE TABLE slack_events (
  event_id        TEXT PRIMARY KEY,                  -- Slack Ev...
  envelope_type   TEXT NOT NULL,                     -- "event_callback" | "url_verification" | ...
  event_type      TEXT NOT NULL,                     -- "message" | "app_mention" | ...
  team_id         TEXT NOT NULL,                     -- Slack T...
  app_id          TEXT NOT NULL,                     -- Slack A...
  event_time      BIGINT NOT NULL,                   -- unix seconds from Slack
  payload         JSONB NOT NULL,                    -- verbatim envelope
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX slack_events_by_team_received
  ON slack_events (team_id, received_at DESC);
CREATE INDEX slack_events_by_type
  ON slack_events (event_type, received_at DESC);

CREATE TABLE slack_workspaces (
  team_id         TEXT PRIMARY KEY,                  -- Slack T...
  team_name       TEXT NOT NULL,
  enterprise_id   TEXT NOT NULL DEFAULT '',          -- Slack E... or ''
  app_id          TEXT NOT NULL,
  bot_user_id     TEXT NOT NULL,                     -- Slack U... for the bot
  scope           TEXT NOT NULL,                     -- comma-separated granted bot scopes
  installed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_event_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE slack_channels (
  team_id           TEXT NOT NULL,
  channel_id        TEXT NOT NULL,                   -- Slack C... or G... (private)
  name              TEXT NOT NULL,
  is_private        BOOLEAN NOT NULL DEFAULT false,
  is_archived       BOOLEAN NOT NULL DEFAULT false,
  created_at_slack  BIGINT NOT NULL DEFAULT 0,
  last_event_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, channel_id)
);

CREATE INDEX slack_channels_by_archived
  ON slack_channels (team_id, is_archived);

CREATE TABLE slack_messages (
  team_id         TEXT NOT NULL,
  channel_id      TEXT NOT NULL,
  ts              TEXT NOT NULL,                     -- Slack message ts (also message ID within channel)
  thread_ts       TEXT NOT NULL DEFAULT '',          -- parent ts when threaded; '' otherwise
  user_id         TEXT NOT NULL DEFAULT '',          -- author Slack U... or B... (bot)
  text            TEXT NOT NULL,
  subtype         TEXT NOT NULL DEFAULT '',          -- "bot_message" | "channel_join" | ...
  is_bot          BOOLEAN NOT NULL DEFAULT false,
  last_event_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, channel_id, ts)
);

CREATE INDEX slack_messages_by_thread
  ON slack_messages (team_id, channel_id, thread_ts) WHERE thread_ts <> '';
CREATE INDEX slack_messages_by_user
  ON slack_messages (team_id, user_id, last_event_at DESC);

CREATE TABLE slack_users (
  team_id         TEXT NOT NULL,
  user_id         TEXT NOT NULL,                     -- Slack U... or B... (bot)
  name            TEXT NOT NULL,                     -- "alice"
  real_name       TEXT NOT NULL DEFAULT '',
  email           TEXT NOT NULL DEFAULT '',
  is_bot          BOOLEAN NOT NULL DEFAULT false,
  is_admin        BOOLEAN NOT NULL DEFAULT false,
  deleted         BOOLEAN NOT NULL DEFAULT false,
  last_event_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, user_id)
);

CREATE INDEX slack_users_by_email
  ON slack_users (team_id, lower(email)) WHERE email <> '';

CREATE TABLE slack_sync_state (
  team_id             TEXT PRIMARY KEY,
  last_event_id       TEXT,                          -- last-seen Slack Ev...
  last_event_received TIMESTAMPTZ,
  token_expires_at    BIGINT NOT NULL DEFAULT 0,     -- unix seconds; 0 = non-rotating legacy token
  installed_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
