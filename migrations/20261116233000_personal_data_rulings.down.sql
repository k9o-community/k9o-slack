ALTER TABLE slack_messages ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
CREATE INDEX slack_messages_by_user
  ON slack_messages (team_id, user_id, last_event_at DESC);
CREATE TABLE slack_sync_state (
  team_id             TEXT PRIMARY KEY,
  last_event_id       TEXT,
  last_event_received TIMESTAMPTZ,
  token_expires_at    BIGINT NOT NULL DEFAULT 0,
  installed_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE slack_workspaces (
  team_id         TEXT PRIMARY KEY,
  team_name       TEXT NOT NULL,
  enterprise_id   TEXT NOT NULL DEFAULT '',
  app_id          TEXT NOT NULL,
  bot_user_id     TEXT NOT NULL,
  scope           TEXT NOT NULL,
  installed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_event_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
