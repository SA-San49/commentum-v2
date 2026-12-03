-- Allow system/public default clients without requiring a pre-existing owner user row
ALTER TABLE clients ALTER COLUMN owner_user_id DROP NOT NULL;

-- Discord-style opaque string API token (cmt_...) for client authentication
ALTER TABLE clients ADD COLUMN IF NOT EXISTS api_token TEXT UNIQUE;

UPDATE clients
SET api_token = 'cmt_' || encode(gen_random_bytes(24), 'hex')
WHERE api_token IS NULL;
