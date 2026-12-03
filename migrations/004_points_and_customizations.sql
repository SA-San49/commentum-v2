-- Commentum v3 — Step 4: Customizations Catalog, Unlocks, Points Cache, Rewards & Adjustments

-- ---------------------------------------------------------------------------
-- 1. Customizations Catalog & User Inventory
-- ---------------------------------------------------------------------------
CREATE TABLE customizations_catalog (
    id              TEXT PRIMARY KEY,
    type            TEXT NOT NULL, -- decoration, banner, nameplate, effect, frame
    title           TEXT NOT NULL,
    category        TEXT NOT NULL,
    url             TEXT NOT NULL,
    asset_id        TEXT,
    description     TEXT,
    metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
    points_required INTEGER NOT NULL DEFAULT 0 CHECK (points_required >= 0),
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    display_order   INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_customizations_type_active ON customizations_catalog(type, is_active, display_order);
CREATE INDEX idx_customizations_category ON customizations_catalog(category);

CREATE TABLE user_unlocked_customizations (
    user_id          BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    customization_id TEXT NOT NULL REFERENCES customizations_catalog(id) ON DELETE CASCADE,
    points_spent     INTEGER NOT NULL DEFAULT 0 CHECK (points_spent >= 0),
    unlocked_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (user_id, customization_id)
);

-- ---------------------------------------------------------------------------
-- 2. Unified User Points Cache (One row per unified users.id)
-- ---------------------------------------------------------------------------
CREATE TABLE user_points (
    user_id        BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    real_points    BIGINT NOT NULL DEFAULT 0,
    total_points   BIGINT NOT NULL DEFAULT 0,
    points_spent   BIGINT NOT NULL DEFAULT 0 CHECK (points_spent >= 0),
    points_bonus   BIGINT NOT NULL DEFAULT 0 CHECK (points_bonus >= 0),
    tier           TEXT NOT NULL DEFAULT 'newcomer',
    streak_days    INTEGER NOT NULL DEFAULT 0 CHECK (streak_days >= 0),
    longest_streak INTEGER NOT NULL DEFAULT 0 CHECK (longest_streak >= 0),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_user_points_leaderboard ON user_points(real_points DESC, user_id ASC);

CREATE TRIGGER trg_user_points_updated_at
    BEFORE UPDATE ON user_points
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- 3. Idempotent Reward Claims / Bonus Deductions
-- ---------------------------------------------------------------------------
CREATE TABLE user_point_rewards (
    id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ref_id     TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('earn', 'spend')),
    points     INTEGER NOT NULL CHECK (points > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_user_point_reward UNIQUE (user_id, ref_id, kind)
);

CREATE INDEX idx_user_point_rewards_user ON user_point_rewards(user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 4. Append-Only Manual Staff Adjustments
-- ---------------------------------------------------------------------------
CREATE TABLE user_point_adjustments (
    id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    actor_id   BIGINT REFERENCES users(id) ON DELETE SET NULL,
    points     BIGINT NOT NULL CHECK (points <> 0),
    reason     TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_user_point_adjustments_user ON user_point_adjustments(user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 5. Points Settings
-- ---------------------------------------------------------------------------
INSERT INTO system_settings (key, value) VALUES
    ('points_enabled', 'true'::jsonb),
    ('points_per_comment', '5'::jsonb),
    ('points_per_reply', '3'::jsonb),
    ('points_per_upvote_received', '2'::jsonb),
    ('points_per_downvote_received', '1'::jsonb),
    ('points_per_vote_cast', '1'::jsonb),
    ('points_per_pinned', '15'::jsonb),
    ('points_streak_7_day_bonus', '10'::jsonb),
    ('points_streak_30_day_bonus', '25'::jsonb),
    ('points_penalty_warning', '20'::jsonb),
    ('points_penalty_mod_delete', '10'::jsonb),
    ('points_penalty_ban', '100'::jsonb),
    ('points_per_ad', '10'::jsonb)
ON CONFLICT (key) DO NOTHING;
