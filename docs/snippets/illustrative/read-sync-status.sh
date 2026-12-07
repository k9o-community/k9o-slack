# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Read the event counts of one Slack workspace.
curl -X GET "<gateway-url>/@<project-slug>/extensions/slack/api/sync/status?installationId=<team-id>" \
  -H "Authorization: Bearer <operator-token>"
