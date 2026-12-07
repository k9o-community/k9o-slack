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
