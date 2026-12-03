-- Commentum v3 — Step 5: Notifications (In-App REST API + Preferences + FCM Device Tokens)

-- ---------------------------------------------------------------------------
-- 1. In-App Notifications (All notification types, unread counts, history)
-- ---------------------------------------------------------------------------
CREATE TABLE notifications (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id   BIGINT REFERENCES clients(id) ON DELETE SET NULL,
    type        TEXT NOT NULL,
    title       TEXT NOT NULL,
    body        TEXT NOT NULL,
    actor_id    BIGINT REFERENCES users(id) ON DELETE SET NULL,
    comment_id  BIGINT REFERENCES comments(id) ON DELETE CASCADE,
    media_id    BIGINT REFERENCES media(id) ON DELETE CASCADE,
    metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_read     BOOLEAN NOT NULL DEFAULT FALSE,
    read_at     TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_notifications_user_created ON notifications(user_id, created_at DESC);
CREATE INDEX idx_notifications_user_unread ON notifications(user_id, type) WHERE is_read = FALSE;

-- ---------------------------------------------------------------------------
-- 2. FCM Device Tokens (Optional push delivery alongside REST API)
-- ---------------------------------------------------------------------------
CREATE TABLE fcm_tokens (
    id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id    BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    fcm_token    TEXT NOT NULL,
    platform     TEXT NOT NULL DEFAULT 'android',
    device_info  JSONB,
    app_version  TEXT,
    is_active    BOOLEAN NOT NULL DEFAULT TRUE,
    last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_fcm_user_token UNIQUE (user_id, fcm_token)
);

CREATE INDEX idx_fcm_tokens_user_active ON fcm_tokens(user_id) WHERE is_active = TRUE;

-- ---------------------------------------------------------------------------
-- 3. Notification Preferences (Per unified user)
-- ---------------------------------------------------------------------------
CREATE TABLE notification_preferences (
    user_id                  BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    notify_on_reply          BOOLEAN NOT NULL DEFAULT TRUE,
    notify_on_vote           BOOLEAN NOT NULL DEFAULT TRUE,
    notify_on_mention        BOOLEAN NOT NULL DEFAULT TRUE,
    notify_on_announcement   BOOLEAN NOT NULL DEFAULT TRUE,
    notify_on_recent_comment BOOLEAN NOT NULL DEFAULT TRUE,
    notify_on_comment_delete BOOLEAN NOT NULL DEFAULT FALSE,
    notify_on_mod_action     BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_notification_prefs_updated_at
    BEFORE UPDATE ON notification_preferences
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
