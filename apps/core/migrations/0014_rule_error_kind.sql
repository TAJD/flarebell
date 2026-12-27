ALTER TABLE rules ADD COLUMN error_kind TEXT;
DROP INDEX idx_rules_target;
CREATE UNIQUE INDEX idx_rules_target ON rules (org_id, service_id, kind, COALESCE(route_pattern, ''), COALESCE(error_kind, ''));
