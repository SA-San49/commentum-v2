-- Commentum v3 — Step 7: Discord User Links & 3-Channel Server Configs

CREATE TABLE discord_links (
    discord_user_id  TEXT PRIMARY KEY,
    user_id          BIGINT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    discord_username TEXT NOT NULL,
    discord_avatar   TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_discord_links_updated_at
    BEFORE UPDATE ON discord_links
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE discord_server_configs (
    guild_id                 TEXT PRIMARY KEY,
    guild_name               TEXT,
    client_id                BIGINT REFERENCES clients(id) ON DELETE SET NULL,
    user_activity_channel_id TEXT,
    updates_channel_id       TEXT,
    moderation_channel_id    TEXT,
    enabled                  BOOLEAN NOT NULL DEFAULT TRUE,
    notification_types       TEXT[] NOT NULL DEFAULT ARRAY[
        'comment_created', 'comment_updated', 'comment_deleted',
        'vote_cast', 'report_filed', 'report_resolved', 'report_dismissed',
        'user_warned', 'user_unwarned', 'user_muted', 'user_unmuted',
        'user_banned', 'user_unbanned',
        'comment_pinned', 'comment_unpinned', 'comment_locked', 'comment_unlocked',
        'announcement_published'
    ],
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_discord_server_configs_updated_at
    BEFORE UPDATE ON discord_server_configs
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
