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
