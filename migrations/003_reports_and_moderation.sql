-- Commentum v3 — Step 3: Normalized Reports & Moderation Audit Logs

-- ---------------------------------------------------------------------------
-- 1. Reports (Replaces serialized JSON array inside comments.reports)
-- ---------------------------------------------------------------------------
CREATE TABLE reports (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    comment_id      BIGINT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
    reporter_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    reason          TEXT NOT NULL CHECK (reason IN ('spam', 'offensive', 'harassment', 'spoiler', 'nsfw', 'off_topic', 'other')),
    notes           TEXT,
    status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved', 'dismissed')),
    reviewed_by     BIGINT REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at     TIMESTAMPTZ,
    review_notes    TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_report_comment_reporter UNIQUE (comment_id, reporter_id)
);

CREATE INDEX idx_reports_status_created ON reports(status, created_at DESC);
CREATE INDEX idx_reports_comment ON reports(comment_id);

-- ---------------------------------------------------------------------------
-- 2. Moderation Audit Logs (Unified history for warnings, mutes, bans, pins, locks, role changes)
-- ---------------------------------------------------------------------------
CREATE TABLE moderation_logs (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_id        BIGINT REFERENCES users(id) ON DELETE SET NULL,
    target_user_id  BIGINT REFERENCES users(id) ON DELETE CASCADE,
    comment_id      BIGINT REFERENCES comments(id) ON DELETE CASCADE,
    action          TEXT NOT NULL,
    reason          TEXT,
    duration_hours  INTEGER,
    metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_mod_logs_target_user ON moderation_logs(target_user_id, created_at DESC);
CREATE INDEX idx_mod_logs_created ON moderation_logs(created_at DESC);

-- ---------------------------------------------------------------------------
-- 3. Moderation & Reporting Settings
-- ---------------------------------------------------------------------------
INSERT INTO system_settings (key, value) VALUES
    ('reporting_enabled', 'true'::jsonb),
    ('rate_limit_reports_per_minute', '3'::jsonb),
    ('rate_limit_reports_per_hour', '10'::jsonb),
    ('user_max_warnings_before_auto_mute', '5'::jsonb),
    ('user_max_warnings_before_auto_ban', '10'::jsonb),
    ('user_default_mute_duration_hours', '24'::jsonb)
ON CONFLICT (key) DO NOTHING;
