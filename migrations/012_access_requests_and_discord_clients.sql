-- Commentum v3 — Step 12: App & Role Access Requests + Main Discord Server Channel Config

ALTER TABLE discord_server_configs
    ADD COLUMN IF NOT EXISTS clients_channel_id TEXT,
    ADD COLUMN IF NOT EXISTS role_requests_channel_id TEXT;

-- Ensure notification_types default includes access request events
ALTER TABLE discord_server_configs
    ALTER COLUMN notification_types SET DEFAULT ARRAY[
        'comment_created', 'comment_updated', 'comment_deleted',
        'vote_cast', 'report_filed', 'report_resolved', 'report_dismissed',
        'user_warned', 'user_unwarned', 'user_muted', 'user_unmuted',
        'user_banned', 'user_unbanned',
        'comment_pinned', 'comment_unpinned', 'comment_locked', 'comment_unlocked',
        'announcement_published',
        'client_app_requested', 'role_access_requested', 'access_request_reviewed'
    ];

-- Configure and enable main Commentum Discord server (1464286788272259219) and #clients (1578266498462388334)
INSERT INTO discord_server_configs (
    guild_id, guild_name,
    user_activity_channel_id, updates_channel_id, moderation_channel_id, clients_channel_id,
    enabled
)
VALUES (
    '1464286788272259219',
    'Commentum',
    '1464286924964368479',
    '1472827345185542155',
    '1467454694317097086',
    '1578266498462388334',
    TRUE
)
ON CONFLICT (guild_id) DO UPDATE
SET guild_name               = COALESCE(NULLIF(discord_server_configs.guild_name, ''), EXCLUDED.guild_name),
    user_activity_channel_id = COALESCE(discord_server_configs.user_activity_channel_id, EXCLUDED.user_activity_channel_id),
    updates_channel_id       = COALESCE(discord_server_configs.updates_channel_id, EXCLUDED.updates_channel_id),
    moderation_channel_id    = COALESCE(discord_server_configs.moderation_channel_id, EXCLUDED.moderation_channel_id),
    clients_channel_id       = EXCLUDED.clients_channel_id,
    enabled                  = TRUE,
    notification_types       = (
        SELECT ARRAY(SELECT DISTINCT x FROM unnest(discord_server_configs.notification_types || ARRAY['client_app_requested', 'role_access_requested', 'access_request_reviewed']) AS t(x))
    );

CREATE TABLE IF NOT EXISTS access_requests (
    id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id            BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    request_type       TEXT NOT NULL CHECK (request_type IN ('client_app', 'role_access')),
    status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),

    -- Client / app access request fields
    app_name           TEXT,
    app_slug           TEXT,
    app_description    TEXT,
    app_website_url    TEXT,
    app_platform       TEXT,
    expected_rpm       INTEGER NOT NULL DEFAULT 10000 CHECK (expected_rpm BETWEEN 1 AND 1000000),

    -- Staff role access request fields
    requested_role     TEXT CHECK (requested_role IS NULL OR requested_role IN ('moderator', 'admin', 'super_admin')),

    -- Shared context
    reason             TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 2000),
    experience         TEXT,
    contact            TEXT,

    -- Review & outcome
    created_client_id  BIGINT REFERENCES clients(id) ON DELETE SET NULL,
    reviewed_by        BIGINT REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at        TIMESTAMPTZ,
    review_notes       TEXT,
    discord_guild_id   TEXT,
    discord_channel_id TEXT,
    discord_message_id TEXT,

    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_pending_access_request_per_type
    ON access_requests(user_id, request_type)
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_access_requests_status_created
    ON access_requests(status, created_at DESC);

CREATE TRIGGER trg_access_requests_updated_at
    BEFORE UPDATE ON access_requests
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
