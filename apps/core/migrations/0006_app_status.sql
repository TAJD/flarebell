ALTER TABLE services ADD COLUMN last_heard_at INTEGER;

CREATE TABLE unregistered_services (
	org_id TEXT NOT NULL,
	name TEXT NOT NULL,
	last_seen_at INTEGER NOT NULL,
	dropped INTEGER NOT NULL,
	PRIMARY KEY (org_id, name)
);
