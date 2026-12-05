-- Commentum v3 — Step 14: Per-User Customization Watchlist (Saved for Future)

CREATE TABLE IF NOT EXISTS user_customization_watchlist (
    user_id          BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    customization_id TEXT NOT NULL REFERENCES customizations_catalog(id) ON DELETE CASCADE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (user_id, customization_id)
);

CREATE INDEX IF NOT EXISTS idx_user_customization_watchlist_user_created
    ON user_customization_watchlist(user_id, created_at DESC);
