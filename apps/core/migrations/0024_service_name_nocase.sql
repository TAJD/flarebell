-- Names that differ only in capitals are one app. Not UNIQUE, because two such apps may exist already.
CREATE INDEX idx_services_name_nocase ON services (org_id, name COLLATE NOCASE);
