-- Commentum v3 — Step 1: Core Identity, Linked Providers, Developer Clients & Sessions
-- Clean PostgreSQL schema replacing legacy multi-row commentum_users + config role lists.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Shared updated_at trigger helper
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------
-- 1. Unified Users (Single Source of Truth)
-- One row = one person across all linked providers (AniList, MAL, SIMKL).
-- ---------------------------------------------------------------------------
CREATE TABLE users (
    id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    username            TEXT NOT NULL CHECK (char_length(username) BETWEEN 1 AND 64),
    avatar_url          TEXT,
    banner_url          TEXT,
    primary_provider    TEXT NOT NULL CHECK (primary_provider IN ('anilist', 'mal', 'simkl')),

    -- Single source of truth for permissions (no separate mod/admin auth or config lists)
    role                TEXT NOT NULL DEFAULT 'user'
                            CHECK (role IN ('user', 'moderator', 'admin', 'super_admin', 'app_owner', 'owner')),

    -- Moderation restrictions (timestamp-based: NULL until = permanent, <= NOW() = expired)
    banned_at           TIMESTAMPTZ,
    banned_until        TIMESTAMPTZ,
    banned_by           BIGINT REFERENCES users(id) ON DELETE SET NULL,
    banned_reason       TEXT,

    muted_at            TIMESTAMPTZ,
    muted_until         TIMESTAMPTZ,
    muted_by            BIGINT REFERENCES users(id) ON DELETE SET NULL,
    muted_reason        TEXT,

    warnings_count      INTEGER NOT NULL DEFAULT 0 CHECK (warnings_count >= 0),

    -- Equipped profile customizations
    avatar_decoration   TEXT,
    banner_theme        TEXT,
    nameplate_theme     TEXT,
    profile_effect_url  TEXT,

    last_seen_at        TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_users_role ON users(role) WHERE role <> 'user';
CREATE INDEX idx_users_username ON users(lower(username));

CREATE TRIGGER trg_users_updated_at
    BEFORE UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- 2. Linked Tracking Providers (AniList / MAL / SIMKL)
-- Replaces both duplicate (client_type, user_id) rows and linked_* columns.
-- ---------------------------------------------------------------------------
CREATE TABLE user_providers (
    id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id             BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider            TEXT NOT NULL CHECK (provider IN ('anilist', 'mal', 'simkl')),
    provider_user_id    TEXT NOT NULL,
    provider_username   TEXT NOT NULL,
    provider_avatar_url TEXT,
    provider_banner_url TEXT,
    is_primary          BOOLEAN NOT NULL DEFAULT FALSE,
    linked_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- One provider account can only belong to one Commentum user
    CONSTRAINT uq_provider_account UNIQUE (provider, provider_user_id),
    -- One Commentum user can link at most one account per provider
    CONSTRAINT uq_user_provider UNIQUE (user_id, provider)
);

-- Guarantee at most one primary provider per user
CREATE UNIQUE INDEX idx_user_providers_primary
    ON user_providers(user_id)
    WHERE is_primary = TRUE;

CREATE INDEX idx_user_providers_user_id ON user_providers(user_id);

CREATE TRIGGER trg_user_providers_updated_at
    BEFORE UPDATE ON user_providers
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- 3. Developer Clients (Apps / Sites Integrating Commentum)
-- Created by a verified developer (owner_user_id) with app info + credentials.
-- ---------------------------------------------------------------------------
CREATE TABLE clients (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_user_id   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name            TEXT NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
    slug            TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$'),
    description     TEXT,
    website_url     TEXT, -- GitHub repo or app homepage
    icon_url        TEXT,
    platform        TEXT NOT NULL CHECK (platform IN ('android', 'ios', 'desktop', 'web', 'bot', 'server', 'other')),

    -- Secret stored hashed (SHA-256 / Argon2); plaintext shown once on creation/rotation
    secret_hash     TEXT NOT NULL,
    secret_prefix   TEXT NOT NULL,

    -- Per-app lifecycle and controls
    status          TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('pending', 'active', 'suspended', 'revoked')),
    rate_limit_rpm  INTEGER NOT NULL DEFAULT 120 CHECK (rate_limit_rpm > 0),
    allowed_origins TEXT[] NOT NULL DEFAULT '{}',

    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_clients_owner ON clients(owner_user_id);
CREATE INDEX idx_clients_status ON clients(status);

CREATE TRIGGER trg_clients_updated_at
    BEFORE UPDATE ON clients
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- 4. User Auth Sessions (Tied to User + Client App)
-- Enables per-app session tracking, token refresh, and instant revocation.
-- ---------------------------------------------------------------------------
CREATE TABLE user_sessions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id           BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    refresh_token_hash  TEXT NOT NULL UNIQUE,
    expires_at          TIMESTAMPTZ NOT NULL,
    revoked_at          TIMESTAMPTZ,
    last_used_at        TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_user_sessions_user ON user_sessions(user_id);
CREATE INDEX idx_user_sessions_client ON user_sessions(client_id);
