CREATE TABLE teams (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	name TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	UNIQUE (org_id, name)
);

CREATE TABLE team_members (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	team_id TEXT NOT NULL REFERENCES teams (id),
	email TEXT NOT NULL,
	verified_at INTEGER,
	created_at INTEGER NOT NULL,
	UNIQUE (org_id, team_id, email)
);

CREATE TABLE services (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	team_id TEXT NOT NULL REFERENCES teams (id),
	name TEXT NOT NULL,
	worker_script TEXT,
	alert_environments_json TEXT NOT NULL DEFAULT '["production"]',
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	UNIQUE (org_id, name)
);
CREATE INDEX idx_services_team ON services (org_id, team_id);

CREATE TABLE rules (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	service_id TEXT NOT NULL REFERENCES services (id),
	route_pattern TEXT,
	kind TEXT NOT NULL DEFAULT 'count' CHECK (kind IN ('count')),
	params_json TEXT NOT NULL DEFAULT '{"count":5,"windowMin":5}',
	cooldown_min INTEGER NOT NULL DEFAULT 30 CHECK (cooldown_min > 0),
	resolve_after_min INTEGER NOT NULL DEFAULT 30 CHECK (resolve_after_min > 0),
	hourly_cap INTEGER NOT NULL DEFAULT 20 CHECK (hourly_cap > 0),
	enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_rules_target ON rules (org_id, service_id, kind, COALESCE(route_pattern, ''));

CREATE TABLE incidents (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	service_id TEXT NOT NULL REFERENCES services (id),
	environment TEXT NOT NULL,
	fingerprint TEXT NOT NULL,
	title TEXT NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('observing', 'open', 'acked', 'resolved', 'regressed', 'expired')),
	count INTEGER NOT NULL DEFAULT 0,
	first_seen_at INTEGER NOT NULL,
	last_seen_at INTEGER NOT NULL,
	first_seen_version TEXT,
	sample_r2_key TEXT,
	updated_at INTEGER NOT NULL,
	UNIQUE (org_id, service_id, environment, fingerprint)
);
CREATE INDEX idx_incidents_recent ON incidents (org_id, last_seen_at);

CREATE TABLE deployments (
	org_id TEXT NOT NULL,
	service_id TEXT NOT NULL REFERENCES services (id),
	version_id TEXT NOT NULL,
	tag TEXT,
	first_seen_at INTEGER NOT NULL,
	PRIMARY KEY (org_id, service_id, version_id)
);

CREATE TABLE notifications (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	incident_id TEXT REFERENCES incidents (id),
	message_id TEXT NOT NULL,
	recipient TEXT NOT NULL,
	transition TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('sent', 'failed', 'capped')),
	error TEXT,
	sent_at INTEGER NOT NULL,
	UNIQUE (org_id, message_id, recipient)
);
CREATE INDEX idx_notifications_recipient ON notifications (org_id, recipient, sent_at);
CREATE INDEX idx_notifications_incident ON notifications (org_id, incident_id);

CREATE TABLE audit_log (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	actor TEXT NOT NULL,
	action TEXT NOT NULL,
	target TEXT NOT NULL,
	detail_json TEXT NOT NULL DEFAULT '{}',
	at INTEGER NOT NULL
);
CREATE INDEX idx_audit_log_at ON audit_log (org_id, at);

PRAGMA optimize;
