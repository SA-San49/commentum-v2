-- Commentum v3 — Step 2: Unified Media (Cross-Mapping), Comments, Edits, Votes & Settings
-- Media stores ONLY identity/cross-provider links (no title, poster, year, or hardcoded type).

-- ---------------------------------------------------------------------------
-- 1. Unified Media + Cross-Provider Links
-- One media row = one shared thread across AniList / MAL / SIMKL / custom apps.
-- ---------------------------------------------------------------------------
CREATE TABLE media (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    canonical_key   TEXT UNIQUE, -- optional deterministic sync key (e.g. from Fribb/mapping sync)
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE media_providers (
    media_id    BIGINT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    provider    TEXT NOT NULL CHECK (provider IN ('anilist', 'mal', 'simkl', 'other')),
    external_id TEXT NOT NULL,
    scope       TEXT NOT NULL DEFAULT '', -- optional disambiguator if a provider reuses numeric IDs; empty by default
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (provider, external_id, scope)
);

CREATE INDEX idx_media_providers_media_id ON media_providers(media_id);

-- ---------------------------------------------------------------------------
-- 2. Comments (Lean rows; author profile & role joined from users)
-- ---------------------------------------------------------------------------
CREATE TABLE comments (
    id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    media_id            BIGINT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    user_id             BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id           BIGINT NOT NULL REFERENCES clients(id),
    source_provider     TEXT NOT NULL CHECK (source_provider IN ('anilist', 'mal', 'simkl', 'other')),
    parent_id           BIGINT REFERENCES comments(id) ON DELETE CASCADE,
    depth               SMALLINT NOT NULL DEFAULT 0 CHECK (depth >= 0),

    content             TEXT NOT NULL CHECK (char_length(content) BETWEEN 1 AND 10000),
    tag                 INTEGER CHECK (tag >= 0), -- episode or chapter number
    labels              TEXT[] NOT NULL DEFAULT '{}', -- e.g. ['general'], ['review'], ['spoiler']

    pinned              BOOLEAN NOT NULL DEFAULT FALSE,
    pinned_at           TIMESTAMPTZ,
    pinned_by           BIGINT REFERENCES users(id) ON DELETE SET NULL,

    locked              BOOLEAN NOT NULL DEFAULT FALSE,
    locked_at           TIMESTAMPTZ,
    locked_by           BIGINT REFERENCES users(id) ON DELETE SET NULL,

    edited_at           TIMESTAMPTZ,
    edit_count          INTEGER NOT NULL DEFAULT 0 CHECK (edit_count >= 0),

    deleted_at          TIMESTAMPTZ,
    deleted_by          BIGINT REFERENCES users(id) ON DELETE SET NULL,

    moderation_action   TEXT,
    moderation_reason   TEXT,
    moderated_at        TIMESTAMPTZ,
    moderated_by        BIGINT REFERENCES users(id) ON DELETE SET NULL,

    upvotes             INTEGER NOT NULL DEFAULT 0 CHECK (upvotes >= 0),
    downvotes           INTEGER NOT NULL DEFAULT 0 CHECK (downvotes >= 0),
    vote_score          INTEGER GENERATED ALWAYS AS (upvotes - downvotes) STORED,

    original_language   TEXT,
    translated_content  TEXT,
    translated_at       TIMESTAMPTZ,

    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_comments_media_roots
    ON comments(media_id, pinned DESC, pinned_at DESC NULLS LAST, created_at DESC)
    WHERE parent_id IS NULL;
CREATE INDEX idx_comments_media_tag ON comments(media_id, tag) WHERE tag IS NOT NULL;
CREATE INDEX idx_comments_labels ON comments USING GIN (labels);
CREATE INDEX idx_comments_parent ON comments(parent_id, created_at ASC) WHERE parent_id IS NOT NULL;
CREATE INDEX idx_comments_user_recent ON comments(user_id, created_at DESC);

CREATE TRIGGER trg_comments_updated_at
    BEFORE UPDATE ON comments
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- 3. Normalized Comment Edit History
-- ---------------------------------------------------------------------------
CREATE TABLE comment_edits (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    comment_id  BIGINT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
    edited_by   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    old_content TEXT NOT NULL,
    new_content TEXT NOT NULL,
    old_tag     INTEGER,
    new_tag     INTEGER,
    old_labels  TEXT[] NOT NULL DEFAULT '{}',
    new_labels  TEXT[] NOT NULL DEFAULT '{}',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_comment_edits_comment ON comment_edits(comment_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 4. Normalized Comment Votes (Zero race conditions)
-- ---------------------------------------------------------------------------
CREATE TABLE comment_votes (
    comment_id  BIGINT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
    user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    vote        SMALLINT NOT NULL CHECK (vote IN (-1, 1)),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (comment_id, user_id)
);

CREATE INDEX idx_comment_votes_user ON comment_votes(user_id);

CREATE TRIGGER trg_comment_votes_updated_at
    BEFORE UPDATE ON comment_votes
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- 5. Runtime System Settings (Typed JSONB)
-- ---------------------------------------------------------------------------
CREATE TABLE system_settings (
    key         TEXT PRIMARY KEY,
    value       JSONB NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO system_settings (key, value) VALUES
    ('system_enabled', 'true'::jsonb),
    ('voting_enabled', 'true'::jsonb),
    ('decorations_enabled', 'true'::jsonb),
    ('max_nesting_level', '10'::jsonb),
    ('banned_keywords', '[]'::jsonb),
    ('comment_cooldown_seconds', '5'::jsonb),
    ('rate_limit_comments_per_minute', '5'::jsonb),
    ('rate_limit_comments_per_hour', '20'::jsonb)
ON CONFLICT (key) DO NOTHING;
