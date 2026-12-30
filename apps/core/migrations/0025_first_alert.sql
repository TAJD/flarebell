-- The error that took the app's first alert, which is sent whatever the rule. NULL until there is one.
ALTER TABLE services ADD COLUMN first_alert TEXT;
UPDATE services SET first_alert = 'before' WHERE last_heard_at IS NOT NULL
	OR EXISTS (SELECT 1 FROM incidents i WHERE i.org_id = services.org_id AND i.service_id = services.id);
