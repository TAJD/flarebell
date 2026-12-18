ALTER TABLE team_members ADD COLUMN verify_token_hash TEXT;
ALTER TABLE team_members ADD COLUMN verify_expires_at INTEGER;
CREATE INDEX idx_team_members_verify ON team_members (verify_token_hash);
