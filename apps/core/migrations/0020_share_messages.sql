-- The setting now covers the API too. The old column stays, unused, as the version already running
-- reads it until the new code is deployed.
ALTER TABLE services ADD COLUMN share_messages INTEGER NOT NULL DEFAULT 0;
UPDATE services SET share_messages = webhook_messages;
