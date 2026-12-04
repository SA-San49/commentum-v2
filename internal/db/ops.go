package db

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type MediaMappingInput struct {
	CanonicalKey string `json:"canonical_key"`
	Tracker      string `json:"tracker"`
	Provider     string `json:"provider,omitempty"`
	ExternalID   string `json:"external_id"`
	Scope        string `json:"scope"`
}

func ListAllSettings(ctx context.Context, pool *pgxpool.Pool) (map[string]json.RawMessage, error) {
	rows, err := pool.Query(ctx, `SELECT key, value FROM system_settings ORDER BY key ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make(map[string]json.RawMessage)
	for rows.Next() {
		var k string
		var v json.RawMessage
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		out[k] = v
	}
	return out, rows.Err()
}

func UpsertSetting(ctx context.Context, pool *pgxpool.Pool, key string, value json.RawMessage) error {
	_, err := pool.Exec(
		ctx,
		`INSERT INTO system_settings (key, value, updated_at)
		 VALUES ($1, $2, NOW())
		 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
		key, value,
	)
	return err
}

// UpsertMediaMappings links batches of (provider, external_id, scope) rows to shared media rows
// identified by canonical_key. If separate media rows already held comments, comments are merged safely.
func UpsertMediaMappings(ctx context.Context, pool *pgxpool.Pool, items []MediaMappingInput) (int, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)

	applied := 0
	for _, it := range items {
		rawTracker := it.Tracker
		if rawTracker == "" {
			rawTracker = it.Provider
		}
		p, ok := NormalizeMediaProvider(rawTracker)
		if !ok || p == "other" || it.ExternalID == "" || it.CanonicalKey == "" {
			continue
		}

		var canonicalMediaID int64
		err := tx.QueryRow(
			ctx,
			`INSERT INTO media (canonical_key) VALUES ($1)
			 ON CONFLICT (canonical_key) DO UPDATE SET canonical_key = EXCLUDED.canonical_key
			 RETURNING id`,
			it.CanonicalKey,
		).Scan(&canonicalMediaID)
		if err != nil {
			return applied, err
		}

		var existingMediaID int64
		err = tx.QueryRow(
			ctx,
			`SELECT media_id FROM media_providers WHERE provider = $1 AND external_id = $2 AND scope = $3`,
			p, it.ExternalID, it.Scope,
		).Scan(&existingMediaID)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return applied, err
		}

		if existingMediaID != 0 && existingMediaID != canonicalMediaID {
			if _, err := tx.Exec(ctx, `UPDATE comments SET media_id = $1 WHERE media_id = $2`, canonicalMediaID, existingMediaID); err != nil {
				return applied, err
			}
			if _, err := tx.Exec(ctx, `UPDATE media_providers SET media_id = $1 WHERE media_id = $2`, canonicalMediaID, existingMediaID); err != nil {
				return applied, err
			}
			_, _ = tx.Exec(ctx, `DELETE FROM media WHERE id = $1`, existingMediaID)
		} else if existingMediaID == 0 {
			if _, err := tx.Exec(
				ctx,
				`INSERT INTO media_providers (media_id, provider, external_id, scope) VALUES ($1, $2, $3, $4)
				 ON CONFLICT (provider, external_id, scope) DO UPDATE SET media_id = EXCLUDED.media_id`,
				canonicalMediaID, p, it.ExternalID, it.Scope,
			); err != nil {
				return applied, err
			}
		}
		applied++
	}

	if err := tx.Commit(ctx); err != nil {
		return applied, err
	}
	return applied, nil
}

type BackupCommentRow struct {
	ID               int64      `json:"id"`
	MediaID          int64      `json:"media_id"`
	UserID           int64      `json:"user_id"`
	Username         string     `json:"username"`
	ClientID         int64      `json:"client_id"`
	SourceProvider   string     `json:"tracker"`
	ParentID         *int64     `json:"parent_id"`
	Depth            int        `json:"depth"`
	Content          string     `json:"content"`
	Tag              *int       `json:"tag"`
	Labels           []string   `json:"labels"`
	Pinned           bool       `json:"pinned"`
	Locked           bool       `json:"locked"`
	EditCount        int        `json:"edit_count"`
	DeletedAt        *time.Time `json:"deleted_at"`
	ModerationAction *string    `json:"moderation_action"`
	Upvotes          int        `json:"upvotes"`
	Downvotes        int        `json:"downvotes"`
	VoteScore        int        `json:"vote_score"`
	OriginalLanguage *string    `json:"original_language"`
	CreatedAt        time.Time  `json:"created_at"`
}

func ExportCommentsBackup(ctx context.Context, pool *pgxpool.Pool) ([]BackupCommentRow, error) {
	rows, err := pool.Query(
		ctx,
		`SELECT c.id, c.media_id, c.user_id, u.username, c.client_id, c.source_provider, c.parent_id, c.depth,
		        c.content, c.tag, c.labels, c.pinned, c.locked, c.edit_count, c.deleted_at,
		        c.moderation_action, c.upvotes, c.downvotes, c.vote_score, c.original_language, c.created_at
		 FROM comments c
		 JOIN users u ON u.id = c.user_id
		 ORDER BY c.id ASC`,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]BackupCommentRow, 0)
	for rows.Next() {
		var r BackupCommentRow
		if err := rows.Scan(
			&r.ID, &r.MediaID, &r.UserID, &r.Username, &r.ClientID, &r.SourceProvider, &r.ParentID, &r.Depth,
			&r.Content, &r.Tag, &r.Labels, &r.Pinned, &r.Locked, &r.EditCount, &r.DeletedAt,
			&r.ModerationAction, &r.Upvotes, &r.Downvotes, &r.VoteScore, &r.OriginalLanguage, &r.CreatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

type SystemStats struct {
	TotalUsers      int64 `json:"total_users"`
	TotalClients    int64 `json:"total_clients"`
	TotalComments   int64 `json:"total_comments"`
	PendingReports  int64 `json:"pending_reports"`
	TotalVotes      int64 `json:"total_votes"`
	BannedUsers     int64 `json:"banned_users"`
	MutedUsers      int64 `json:"muted_users"`
}

func GetSystemStats(ctx context.Context, pool *pgxpool.Pool) (*SystemStats, error) {
	var s SystemStats
	err := pool.QueryRow(
		ctx,
		`SELECT
			(SELECT COUNT(*) FROM users),
			(SELECT COUNT(*) FROM clients WHERE status = 'active'),
			(SELECT COUNT(*) FROM comments WHERE deleted_at IS NULL),
			(SELECT COUNT(*) FROM reports WHERE status = 'pending'),
			(SELECT COUNT(*) FROM comment_votes),
			(SELECT COUNT(*) FROM users WHERE banned_at IS NOT NULL AND (banned_until IS NULL OR banned_until > NOW())),
			(SELECT COUNT(*) FROM users WHERE muted_at IS NOT NULL AND (muted_until IS NULL OR muted_until > NOW()))`,
	).Scan(&s.TotalUsers, &s.TotalClients, &s.TotalComments, &s.PendingReports, &s.TotalVotes, &s.BannedUsers, &s.MutedUsers)
	return &s, err
}
