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
