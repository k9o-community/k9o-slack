-- k9o-slack: two small tables, no personal data.
--   slack_rate_counters: chat sends counted in one minute of the install (outbound_api_rate_limit_per_minute); one count per send frame; minute_bucket is whole minutes since the epoch.
--   slack_dropped_counts: events acknowledged and dropped, one row per label: `type:<event type>` for a type that is not in enabled_event_types (`type:other` for a type that is not one of the twelve) and `channel:<event type>` for a channel the ingest lists refuse. No channel id, event id or delivery id is kept.
CREATE TABLE slack_rate_counters (
  minute_bucket BIGINT PRIMARY KEY,
  count         INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE slack_dropped_counts (
  label TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);
