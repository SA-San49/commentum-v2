-- Commentum v3 — Step 6: Announcements (Scoped to Registered Clients or Global)

CREATE TABLE announcements (
    id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    client_id         BIGINT REFERENCES clients(id) ON DELETE CASCADE, -- NULL = global across all clients
    author_id         BIGINT REFERENCES users(id) ON DELETE SET NULL,
    title             TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
    short_description TEXT NOT NULL CHECK (char_length(short_description) BETWEEN 1 AND 500),
    full_content      TEXT NOT NULL,
    category          TEXT NOT NULL DEFAULT 'general',
    priority          INTEGER NOT NULL DEFAULT 0,
    target_roles      TEXT[] NOT NULL DEFAULT '{}',
    status            TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
    pinned            BOOLEAN NOT NULL DEFAULT FALSE,
    featured          BOOLEAN NOT NULL DEFAULT FALSE,
    published_at      TIMESTAMPTZ,
    expires_at        TIMESTAMPTZ,
    view_count        INTEGER NOT NULL DEFAULT 0 CHECK (view_count >= 0),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_announcements_client_status ON announcements(client_id, status, pinned DESC, priority DESC, published_at DESC);

CREATE TRIGGER trg_announcements_updated_at
    BEFORE UPDATE ON announcements
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE announcement_reads (
    announcement_id BIGINT NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
    user_id         BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    read_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (announcement_id, user_id)
);

CREATE INDEX idx_announcement_reads_user ON announcement_reads(user_id);

CREATE TABLE announcement_views (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    announcement_id BIGINT NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
    user_id         BIGINT REFERENCES users(id) ON DELETE SET NULL,
    client_id       BIGINT REFERENCES clients(id) ON DELETE SET NULL,
    viewed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_announcement_views_ann ON announcement_views(announcement_id);
