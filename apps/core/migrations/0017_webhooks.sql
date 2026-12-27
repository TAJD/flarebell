-- A team's webhooks, and what happened to each event sent to one.
CREATE TABLE webhooks (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	team_id TEXT NOT NULL REFERENCES teams (id),
	name TEXT NOT NULL,
	url TEXT NOT NULL,
	secret TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	last_ok_at INTEGER,
	last_error TEXT,
	last_error_at INTEGER,
	UNIQUE (org_id, team_id, name)
);

CREATE TABLE webhook_deliveries (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	incident_id TEXT NOT NULL,
	webhook_id TEXT NOT NULL,
	webhook_name TEXT NOT NULL,
	message_id TEXT NOT NULL,
	type TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('delivered', 'retrying', 'failed')),
	error TEXT,
	at INTEGER NOT NULL,
	UNIQUE (org_id, message_id, webhook_id)
);

CREATE INDEX webhook_deliveries_incident ON webhook_deliveries (org_id, incident_id, at);

ALTER TABLE services ADD COLUMN webhook_messages INTEGER NOT NULL DEFAULT 0;
