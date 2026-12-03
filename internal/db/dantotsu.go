package db

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type DantotsuMapping struct {
	DantotsuCommentID  int64
	CommentID          int64
	AniListMediaID     int64
	Origin             string
	DantotsuReplyCount int
}

type DantotsuTokenRecord struct {
	AniListUserID     string
	UserID            *int64
	Username          string
	AniListToken      string
	DantotsuAuthToken string
	IsMod             bool
	IsAdmin           bool
	LastVerifiedAt    time.Time
	UpdatedAt         time.Time
}

func UpsertDantotsuToken(ctx context.Context, pool *pgxpool.Pool, rec DantotsuTokenRecord) error {
	_, err := pool.Exec(
		ctx,
		`INSERT INTO dantotsu_tokens
		 (anilist_user_id, user_id, username, anilist_token, dantotsu_auth_token, is_mod, is_admin, last_verified_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
		 ON CONFLICT (anilist_user_id) DO UPDATE
		 SET user_id             = COALESCE(EXCLUDED.user_id, dantotsu_tokens.user_id),
		     username            = EXCLUDED.username,
		     anilist_token       = EXCLUDED.anilist_token,
		     dantotsu_auth_token = EXCLUDED.dantotsu_auth_token,
		     is_mod              = EXCLUDED.is_mod,
		     is_admin            = EXCLUDED.is_admin,
		     last_verified_at    = NOW()`,
		rec.AniListUserID, rec.UserID, rec.Username, rec.AniListToken, rec.DantotsuAuthToken, rec.IsMod, rec.IsAdmin,
	)
	return err
}

func GetDantotsuTokenByUserID(ctx context.Context, pool *pgxpool.Pool, userID int64) (*DantotsuTokenRecord, error) {
	var r DantotsuTokenRecord
	err := pool.QueryRow(
		ctx,
		`SELECT anilist_user_id, user_id, username, anilist_token, dantotsu_auth_token, is_mod, is_admin, last_verified_at, updated_at
		 FROM dantotsu_tokens
		 WHERE user_id = $1
		 LIMIT 1`,
		userID,
	).Scan(&r.AniListUserID, &r.UserID, &r.Username, &r.AniListToken, &r.DantotsuAuthToken, &r.IsMod, &r.IsAdmin, &r.LastVerifiedAt, &r.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &r, nil
}

func GetDantotsuModToken(ctx context.Context, pool *pgxpool.Pool) (*DantotsuTokenRecord, error) {
	var r DantotsuTokenRecord
	err := pool.QueryRow(
		ctx,
		`SELECT anilist_user_id, user_id, username, anilist_token, dantotsu_auth_token, is_mod, is_admin, last_verified_at, updated_at
		 FROM dantotsu_tokens
		 ORDER BY is_mod DESC, is_admin DESC, updated_at DESC
		 LIMIT 1`,
	).Scan(&r.AniListUserID, &r.UserID, &r.Username, &r.AniListToken, &r.DantotsuAuthToken, &r.IsMod, &r.IsAdmin, &r.LastVerifiedAt, &r.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &r, nil
}

func GetAniListIDForMedia(ctx context.Context, pool *pgxpool.Pool, mediaID int64) (int64, error) {
	var extID string
	err := pool.QueryRow(
		ctx,
		`SELECT external_id FROM media_providers WHERE media_id = $1 AND provider = 'anilist' LIMIT 1`,
		mediaID,
	).Scan(&extID)
	if err != nil {
		return 0, err
	}
	n, err := strconv.ParseInt(strings.TrimSpace(extID), 10, 64)
	if err != nil || n <= 0 {
		return 0, errors.New("non-numeric anilist media id")
	}
	return n, nil
}

func GetDantotsuMappingByCommentID(ctx context.Context, pool *pgxpool.Pool, commentID int64) (*DantotsuMapping, error) {
	var m DantotsuMapping
	err := pool.QueryRow(
		ctx,
		`SELECT dantotsu_comment_id, comment_id, anilist_media_id, origin, dantotsu_reply_count
		 FROM dantotsu_id_mappings WHERE comment_id = $1`,
		commentID,
	).Scan(&m.DantotsuCommentID, &m.CommentID, &m.AniListMediaID, &m.Origin, &m.DantotsuReplyCount)
	if err != nil {
		return nil, err
	}
	return &m, nil
}

func GetDantotsuMappingsMap(ctx context.Context, pool *pgxpool.Pool, danIDs []int64) (map[int64]DantotsuMapping, error) {
	out := make(map[int64]DantotsuMapping)
	if len(danIDs) == 0 {
		return out, nil
	}
	rows, err := pool.Query(
		ctx,
		`SELECT dantotsu_comment_id, comment_id, anilist_media_id, origin, dantotsu_reply_count
		 FROM dantotsu_id_mappings
		 WHERE dantotsu_comment_id = ANY($1)`,
		danIDs,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var m DantotsuMapping
		if err := rows.Scan(&m.DantotsuCommentID, &m.CommentID, &m.AniListMediaID, &m.Origin, &m.DantotsuReplyCount); err != nil {
			return nil, err
		}
		out[m.DantotsuCommentID] = m
	}
	return out, rows.Err()
}

func UpsertDantotsuMapping(ctx context.Context, pool *pgxpool.Pool, danID, commentID, anilistMediaID int64, origin string, danReplyCount int) error {
	if danReplyCount < 0 {
		danReplyCount = 0
	}
	_, err := pool.Exec(
		ctx,
		`INSERT INTO dantotsu_id_mappings (dantotsu_comment_id, comment_id, anilist_media_id, origin, dantotsu_reply_count)
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (dantotsu_comment_id) DO UPDATE
		 SET comment_id           = EXCLUDED.comment_id,
		     anilist_media_id     = EXCLUDED.anilist_media_id,
		     dantotsu_reply_count = GREATEST(0, EXCLUDED.dantotsu_reply_count)`,
		danID, commentID, anilistMediaID, origin, danReplyCount,
	)
	return err
}

// EnsureAniListShadowUser ensures a unified users + user_providers row exists for an ingested Dantotsu author.
func EnsureAniListShadowUser(ctx context.Context, pool *pgxpool.Pool, anilistUserID, username, avatarURL string, isStaff bool) (int64, error) {
	var userID int64
	err := pool.QueryRow(
		ctx,
		`SELECT user_id FROM user_providers WHERE provider = 'anilist' AND provider_user_id = $1`,
		anilistUserID,
	).Scan(&userID)
	if err == nil {
		return userID, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return 0, err
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)

	if err := tx.QueryRow(
		ctx,
		`SELECT user_id FROM user_providers WHERE provider = 'anilist' AND provider_user_id = $1`,
		anilistUserID,
	).Scan(&userID); err == nil {
		return userID, nil
	}

	if username == "" {
		username = "anilist_" + anilistUserID
	}
	if len(username) > 64 {
		username = username[:64]
	}
	role := "user"
	if isStaff {
		role = "moderator"
	}

	if err := tx.QueryRow(
		ctx,
		`INSERT INTO users (username, avatar_url, primary_provider, role)
		 VALUES ($1, NULLIF($2, ''), 'anilist', $3)
		 RETURNING id`,
		username, avatarURL, role,
	).Scan(&userID); err != nil {
		return 0, err
	}

	if _, err := tx.Exec(
		ctx,
		`INSERT INTO user_providers (user_id, provider, provider_user_id, provider_username, provider_avatar_url, is_primary)
		 VALUES ($1, 'anilist', $2, $3, NULLIF($4, ''), TRUE)
		 ON CONFLICT (provider, provider_user_id) DO NOTHING`,
		userID, anilistUserID, username, avatarURL,
	); err != nil {
		return 0, err
	}

	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return userID, nil
}

func IngestDantotsuComment(ctx context.Context, pool *pgxpool.Pool, mediaID, userID, clientID int64, parentID *int64, depth int, content string, tag *int, deleted bool, upvotes, downvotes int, createdAt time.Time) (int64, error) {
	if createdAt.IsZero() {
		createdAt = time.Now().UTC()
	}
	var deletedAt *time.Time
	if deleted {
		deletedAt = &createdAt
	}
	if content == "" {
		if deleted {
			content = "[deleted]"
		} else {
			content = " "
		}
	}
	if len(content) > 10000 {
		content = content[:10000]
	}

	// Deduplicate by (media_id, user_id, created_at) if already inserted earlier
	var existingID int64
	if err := pool.QueryRow(
		ctx,
		`SELECT id FROM comments WHERE media_id = $1 AND user_id = $2 AND created_at = $3 LIMIT 1`,
		mediaID, userID, createdAt,
	).Scan(&existingID); err == nil {
		return existingID, nil
	}

	var id int64
	err := pool.QueryRow(
		ctx,
		`INSERT INTO comments
		 (media_id, user_id, client_id, source_provider, parent_id, depth, content, tag, deleted_at, upvotes, downvotes, created_at, updated_at)
		 VALUES ($1, $2, $3, 'anilist', $4, $5, $6, $7, $8, GREATEST(0, $9), GREATEST(0, $10), $11, $11)
		 RETURNING id`,
		mediaID, userID, clientID, parentID, depth, content, tag, deletedAt, upvotes, downvotes, createdAt,
	).Scan(&id)
	return id, err
}

func ReconcileDantotsuComment(ctx context.Context, pool *pgxpool.Pool, commentID int64, danDeleted bool, danContent string, danUpvotes, danDownvotes, danReplyCount int, origin string) error {
	if danReplyCount >= 0 {
		_, _ = pool.Exec(
			ctx,
			`UPDATE dantotsu_id_mappings SET dantotsu_reply_count = $2 WHERE comment_id = $1 AND dantotsu_reply_count <> $2`,
			commentID, danReplyCount,
		)
	}

	var (
		curContent string
		curDeleted bool
		curUp      int
		curDown    int
	)
	err := pool.QueryRow(
		ctx,
		`SELECT content, deleted_at IS NOT NULL, upvotes, downvotes FROM comments WHERE id = $1`,
		commentID,
	).Scan(&curContent, &curDeleted, &curUp, &curDown)
	if err != nil || curDeleted {
		return err
	}

	if danDeleted {
		_, err = pool.Exec(
			ctx,
			`UPDATE comments SET deleted_at = NOW(), moderation_action = 'dantotsu_sync_delete' WHERE id = $1 AND deleted_at IS NULL`,
			commentID,
		)
		return err
	}

	trimmed := strings.TrimSpace(danContent)
	if origin == "commentum" && strings.HasPrefix(trimmed, "||") && strings.HasSuffix(trimmed, "||") && len(trimmed) >= 4 {
		trimmed = strings.TrimSpace(trimmed[2 : len(trimmed)-2])
	}
	if len(trimmed) > 10000 {
		trimmed = trimmed[:10000]
	}

	if trimmed != "" && trimmed != strings.TrimSpace(curContent) {
		tx, err := pool.Begin(ctx)
		if err != nil {
			return err
		}
		defer tx.Rollback(ctx)
		_, _ = tx.Exec(
			ctx,
			`INSERT INTO comment_edits (comment_id, edited_by, old_content, new_content)
			 SELECT id, user_id, content, $2 FROM comments WHERE id = $1`,
			commentID, trimmed,
		)
		_, err = tx.Exec(
			ctx,
			`UPDATE comments SET content = $2, edited_at = NOW(), edit_count = edit_count + 1 WHERE id = $1`,
			commentID, trimmed,
		)
		if err != nil {
			return err
		}
		if err := tx.Commit(ctx); err != nil {
			return err
		}
	}

	if danUpvotes != curUp || danDownvotes != curDown {
		_, err = pool.Exec(
			ctx,
			`UPDATE comments SET upvotes = GREATEST(0, $2), downvotes = GREATEST(0, $3) WHERE id = $1`,
			commentID, danUpvotes, danDownvotes,
		)
	}
	return err
}

func EnsureDantotsuClientRow(ctx context.Context, pool *pgxpool.Pool) (int64, error) {
	const danSlug = "dantotsu-sync"
	var id int64
	if err := pool.QueryRow(ctx, `SELECT id FROM clients WHERE slug = $1`, danSlug).Scan(&id); err == nil {
		return id, nil
	}

	// Ensure a system owner user exists for the internal Dantotsu sync client if DB is fresh
	var ownerID int64
	err := pool.QueryRow(ctx, `SELECT id FROM users ORDER BY id ASC LIMIT 1`).Scan(&ownerID)
	if errors.Is(err, pgx.ErrNoRows) {
		if err := pool.QueryRow(
			ctx,
			`INSERT INTO users (username, primary_provider, role) VALUES ('dantotsu-sync', 'anilist', 'user') RETURNING id`,
		).Scan(&ownerID); err != nil {
			return 0, err
		}
		_, _ = pool.Exec(
			ctx,
			`INSERT INTO user_providers (user_id, provider, provider_user_id, provider_username, is_primary)
			 VALUES ($1, 'anilist', '0', 'dantotsu-sync', TRUE) ON CONFLICT DO NOTHING`,
			ownerID,
		)
	} else if err != nil {
		return 0, err
	}

	return EnsureSystemClientBySlug(
		ctx, pool,
		danSlug,
		"Dantotsu Sync",
		"System client for 2-way Dantotsu comment sync",
		"server",
		"sys_dan",
		ownerID,
	)
}

func GetDantotsuSyncStatus(ctx context.Context, pool *pgxpool.Pool) (int64, int64, error) {
	var mappings, tokens int64
	err := pool.QueryRow(
		ctx,
		`SELECT (SELECT COUNT(*) FROM dantotsu_id_mappings), (SELECT COUNT(*) FROM dantotsu_tokens)`,
	).Scan(&mappings, &tokens)
	return mappings, tokens, err
}
