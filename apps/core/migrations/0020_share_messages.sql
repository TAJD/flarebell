-- The setting now covers the API too. No release has had the old name.
ALTER TABLE services RENAME COLUMN webhook_messages TO share_messages;
