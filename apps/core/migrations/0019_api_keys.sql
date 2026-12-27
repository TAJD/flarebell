-- Keys that tools and agents use the API with. Only a key's hash is kept, and a revoked key
-- keeps its row, so that its name is never used again.
CREATE TABLE api_keys (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	name TEXT NOT NULL,
	key_hash TEXT NOT NULL UNIQUE,
	apps_json TEXT NOT NULL,
	actions_json TEXT NOT NULL,
	created_by TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	last_used_at INTEGER,
	revoked_at INTEGER,
	UNIQUE (org_id, name)
);

-- For the API's list of alerts, which reads D1 alone.
ALTER TABLE incidents ADD COLUMN opened_at INTEGER;
ALTER TABLE incidents ADD COLUMN error_name TEXT;
