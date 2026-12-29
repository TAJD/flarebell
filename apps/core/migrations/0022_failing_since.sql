-- When an email first failed. Its sent_at moves with each retry.
ALTER TABLE notifications ADD COLUMN failing_since INTEGER;

-- The status banner reads the latest of each status on every page.
CREATE INDEX idx_notifications_status ON notifications (org_id, status, sent_at);
