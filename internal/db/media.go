package db

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var ErrUnsupportedMediaProvider = errors.New("unsupported media provider (expected anilist, mal, simkl, or other)")

func NormalizeMediaProvider(p string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case "anilist":
		return "anilist", true
	case "mal", "myanimelist":
		return "mal", true
	case "simkl":
		return "simkl", true
	case "other":
		return "other", true
	default:
		return "", false
	}
}

// FindMediaID returns the unified media.id for (provider, externalID, scope) without creating one.
func FindMediaID(ctx context.Context, pool *pgxpool.Pool, provider, externalID, scope string) (int64, error) {
	var mediaID int64
	err := pool.QueryRow(
		ctx,
		`SELECT media_id FROM media_providers WHERE provider = $1 AND external_id = $2 AND scope = $3`,
		provider, externalID, scope,
	).Scan(&mediaID)
	if err != nil {
		return 0, err
	}
	return mediaID, nil
}

// ResolveOrCreateMedia finds the unified media.id for (provider, externalID, scope),
// or atomically creates a new media row + link if none exists yet.
func ResolveOrCreateMedia(ctx context.Context, pool *pgxpool.Pool, provider, externalID, scope string) (int64, error) {
	if id, err := FindMediaID(ctx, pool, provider, externalID, scope); err == nil {
		return id, nil
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return 0, err
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)

	var mediaID int64
	err = tx.QueryRow(
		ctx,
		`SELECT media_id FROM media_providers WHERE provider = $1 AND external_id = $2 AND scope = $3`,
		provider, externalID, scope,
	).Scan(&mediaID)
	if err == nil {
		return mediaID, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return 0, err
	}

	if err := tx.QueryRow(ctx, `INSERT INTO media DEFAULT VALUES RETURNING id`).Scan(&mediaID); err != nil {
		return 0, err
	}

	_, err = tx.Exec(
		ctx,
		`INSERT INTO media_providers (media_id, provider, external_id, scope)
		 VALUES ($1, $2, $3, $4)
		 ON CONFLICT (provider, external_id, scope) DO NOTHING`,
		mediaID, provider, externalID, scope,
	)
	if err != nil {
		return 0, err
	}

	// If a concurrent request inserted the link first, fetch its media_id cleanly.
	if err := tx.QueryRow(
		ctx,
		`SELECT media_id FROM media_providers WHERE provider = $1 AND external_id = $2 AND scope = $3`,
		provider, externalID, scope,
	).Scan(&mediaID); err != nil {
		return 0, err
	}

	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return mediaID, nil
}
