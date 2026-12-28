-- Alerts handed to an agent as Projektor tickets.
ALTER TABLE services ADD COLUMN projektor_project TEXT;

-- One row per org. No row means hand-offs are running.
CREATE TABLE handoff_settings (
	org_id TEXT PRIMARY KEY,
	stopped INTEGER NOT NULL
);

CREATE TABLE handoffs (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	incident_id TEXT NOT NULL,
	service_id TEXT NOT NULL,
	project TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('filing', 'failed', 'filed')),
	error TEXT,
	attempts INTEGER NOT NULL,
	-- started_at moves with each attempt, so the daily limit counts by created_at.
	started_at INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	ref TEXT,
	commented_at INTEGER,
	comment_error TEXT,
	UNIQUE (org_id, incident_id)
);

CREATE INDEX handoffs_service_created ON handoffs (org_id, service_id, created_at);
