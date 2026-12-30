-- Which way of reporting the app uses. NULL for one made before this, or by the admin API.
ALTER TABLE integrations ADD COLUMN client TEXT CHECK (client IN ('js', 'other'));
