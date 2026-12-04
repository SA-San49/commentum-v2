package db

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var ErrUnsupportedMediaProvider = errors.New("unsupported media tracker (expected anilist, mal, simkl, or other)")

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

// LoadMediaExternalIDs batch-loads external tracker media IDs (e.g. {"anilist": "21", "mal": "21"})
// keyed by internal media.id.
func LoadMediaExternalIDs(ctx context.Context, pool *pgxpool.Pool, mediaIDs []int64) (map[int64]map[string]string, error) {
	out := make(map[int64]map[string]string)
	if len(mediaIDs) == 0 {
		return out, nil
	}

	seen := make(map[int64]struct{}, len(mediaIDs))
	uniqueIDs := make([]int64, 0, len(mediaIDs))
	for _, id := range mediaIDs {
		if id <= 0 {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		uniqueIDs = append(uniqueIDs, id)
	}
	if len(uniqueIDs) == 0 {
		return out, nil
	}

	rows, err := pool.Query(
		ctx,
		`SELECT media_id, provider, external_id, scope
		 FROM media_providers
		 WHERE media_id = ANY($1)
		 ORDER BY media_id ASC, provider ASC, scope ASC`,
		uniqueIDs,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	for rows.Next() {
		var mid int64
		var provider, externalID, scope string
		if err := rows.Scan(&mid, &provider, &externalID, &scope); err != nil {
			return nil, err
		}
		if out[mid] == nil {
			out[mid] = make(map[string]string)
		}
		key := provider
		if scope != "" {
			if _, exists := out[mid][key]; exists {
				key = provider + ":" + scope
			}
		}
		out[mid][key] = externalID
	}
	return out, rows.Err()
}

// GetMediaExternalIDs returns external tracker IDs for a single internal media.id.
func GetMediaExternalIDs(ctx context.Context, pool *pgxpool.Pool, mediaID int64) (map[string]string, error) {
	if mediaID <= 0 {
		return map[string]string{}, nil
	}
	byMedia, err := LoadMediaExternalIDs(ctx, pool, []int64{mediaID})
	if err != nil {
		return nil, err
	}
	if m := byMedia[mediaID]; m != nil {
		return m, nil
	}
	return map[string]string{}, nil
}
