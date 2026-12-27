-- What an alert did by itself (it opened, came back or went quiet) and the notes on it.
CREATE TABLE incident_history (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL,
	incident_id TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('open', 'regressed', 'resolved', 'note')),
	actor TEXT,
	body TEXT,
	at INTEGER NOT NULL
);

CREATE INDEX incident_history_incident ON incident_history (org_id, incident_id, at);
