CREATE TABLE integrations (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	service_id TEXT NOT NULL REFERENCES services (id),
	environment TEXT NOT NULL,
	enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	UNIQUE (org_id, service_id, environment)
);

CREATE TABLE integration_keys (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	integration_id TEXT NOT NULL REFERENCES integrations (id),
	public_key TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	UNIQUE (org_id, integration_id, public_key)
);
