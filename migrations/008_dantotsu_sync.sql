-- Commentum v3 — Step 8: 2-Way Dantotsu Sync (ID Mappings & Auth Token Cache)

CREATE TABLE dantotsu_id_mappings (
    dantotsu_comment_id  BIGINT PRIMARY KEY,
    comment_id           BIGINT NOT NULL UNIQUE REFERENCES comments(id) ON DELETE CASCADE,
    anilist_media_id     BIGINT NOT NULL,
    origin               TEXT NOT NULL DEFAULT 'dantotsu' CHECK (origin IN ('commentum', 'dantotsu')),
    dantotsu_reply_count INTEGER NOT NULL DEFAULT 0 CHECK (dantotsu_reply_count >= 0),
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_dantotsu_mappings_media ON dantotsu_id_mappings(anilist_media_id);

CREATE TABLE dantotsu_tokens (
    anilist_user_id     TEXT PRIMARY KEY,
    user_id             BIGINT REFERENCES users(id) ON DELETE CASCADE,
    username            TEXT NOT NULL DEFAULT '',
    anilist_token       TEXT NOT NULL,
    dantotsu_auth_token TEXT NOT NULL,
    is_mod              BOOLEAN NOT NULL DEFAULT FALSE,
    is_admin            BOOLEAN NOT NULL DEFAULT FALSE,
    last_verified_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_dantotsu_tokens_user_id ON dantotsu_tokens(user_id) WHERE user_id IS NOT NULL;
CREATE INDEX idx_dantotsu_tokens_mod ON dantotsu_tokens(is_mod DESC, is_admin DESC, updated_at DESC);

CREATE TRIGGER trg_dantotsu_tokens_updated_at
    BEFORE UPDATE ON dantotsu_tokens
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
