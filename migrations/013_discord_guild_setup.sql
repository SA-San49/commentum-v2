-- Commentum v3 — Step 13: One-step Discord Server Auto-Setup & Scoped Commentum Mod Role

ALTER TABLE access_requests
    ADD COLUMN IF NOT EXISTS discord_server_id TEXT;

ALTER TABLE discord_server_configs
    ADD COLUMN IF NOT EXISTS mod_role_id TEXT;

UPDATE discord_server_configs
SET mod_role_id = COALESCE(mod_role_id, '1466340990901031131')
WHERE guild_id = '1464286788272259219';
