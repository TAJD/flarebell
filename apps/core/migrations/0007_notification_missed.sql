ALTER TABLE notifications ADD COLUMN missed_since INTEGER;

CREATE INDEX idx_notifications_missed ON notifications (org_id, recipient)
WHERE missed_since IS NOT NULL AND summary_id IS NULL;
