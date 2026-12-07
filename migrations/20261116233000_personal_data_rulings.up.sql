-- k9o-slack: drop the two tables nothing in the packaged function writes (and the status route that read them), and stop storing a message's author.
DROP TABLE slack_workspaces;
DROP TABLE slack_sync_state;
DROP INDEX slack_messages_by_user;
ALTER TABLE slack_messages DROP COLUMN user_id;
