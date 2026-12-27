-- Nothing has written to deployments before now, so it can be made again.
DROP TABLE deployments;
CREATE TABLE deployments (
	org_id TEXT NOT NULL,
	service_id TEXT NOT NULL REFERENCES services (id),
	environment TEXT NOT NULL,
	version_id TEXT NOT NULL,
	tag TEXT,
	created_at INTEGER,
	first_seen_at INTEGER NOT NULL,
	PRIMARY KEY (org_id, service_id, environment, version_id)
);

ALTER TABLE incidents ADD COLUMN new_in_version TEXT;
