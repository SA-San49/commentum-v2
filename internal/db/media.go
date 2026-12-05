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

// scopeIsManga reports whether a scope hint refers to manga/novels.
func scopeIsManga(scope string) bool {
	l := strings.ToLower(scope)
	return strings.Contains(l, "manga") || strings.Contains(l, "novel")
}

// NormalizeScope canonicalises the client-supplied scope hint.
//
// For AniList and MAL the scope is only a hint about the KIND of title (anime
// vs manga), because both share numeric ID spaces. Anime is the default and
// stored with an empty scope; manga/novel are stored as "manga". Simkl and
// other providers keep their scope untouched.
func NormalizeScope(provider, scope string) string {
	scope = strings.TrimSpace(scope)
	if provider != "anilist" && provider != "mal" {
		return scope
	}
	if scopeIsManga(scope) {
		return "manga"
	}
	return ""
}

type rowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// findMediaID looks up a media row. For AniList/MAL the scope is used only to
// pick the kind (anime vs manga), never as an exact filter, so rows stored
// under legacy scopes (e.g. "anime") are still found. For other providers the
// scope still has to match exactly.
func findMediaID(ctx context.Context, q rowQuerier, provider, externalID, scope string) (int64, error) {
	var mediaID int64
	if provider == "anilist" || provider == "mal" {
		want := NormalizeScope(provider, scope)
		err := q.QueryRow(
			ctx,
			`SELECT media_id FROM media_providers
			 WHERE provider = $1 AND external_id = $2
			   AND ((lower(scope) LIKE '%manga%' OR lower(scope) LIKE '%novel%') = $3)
			 ORDER BY (scope = $4) DESC, (scope = '') DESC, media_id ASC
			 LIMIT 1`,
			provider, externalID, want == "manga", want,
		).Scan(&mediaID)
		return mediaID, err
	}
	err := q.QueryRow(
		ctx,
		`SELECT media_id FROM media_providers WHERE provider = $1 AND external_id = $2 AND scope = $3`,
		provider, externalID, scope,
	).Scan(&mediaID)
	return mediaID, err
}

// FindMediaID returns the unified media.id for (provider, externalID, scope) without creating one.
func FindMediaID(ctx context.Context, pool *pgxpool.Pool, provider, externalID, scope string) (int64, error) {
	return findMediaID(ctx, pool, provider, externalID, scope)
}

// ResolveOrCreateMedia finds the unified media.id for (provider, externalID, scope),
// or atomically creates a new media row + link if none exists yet.
func ResolveOrCreateMedia(ctx context.Context, pool *pgxpool.Pool, provider, externalID, scope string) (int64, error) {
	scope = NormalizeScope(provider, scope)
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

// UpsertCrossMappedBundle links a discovered map of provider->externalID onto one canonical media row,
// merging separate provider threads safely into the canonical row when needed.
func UpsertCrossMappedBundle(ctx context.Context, pool *pgxpool.Pool, providersMap map[string]string, scope string) (int64, map[string]string, error) {
	if len(providersMap) == 0 {
		return 0, nil, errors.New("empty provider bundle")
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return 0, nil, err
	}
	defer tx.Rollback(ctx)

	order := []string{"anilist", "mal", "simkl", "other"}
	var canonicalID int64
	distinctIDs := make(map[int64]struct{})

	for _, prov := range order {
		extID := strings.TrimSpace(providersMap[prov])
		if extID == "" {
			continue
		}
		mid, err := findMediaID(ctx, tx, prov, extID, scope)
		if err == nil && mid > 0 {
			distinctIDs[mid] = struct{}{}
			if canonicalID == 0 || prov == "anilist" {
				canonicalID = mid
			}
		}
	}

	if canonicalID == 0 {
		if err := tx.QueryRow(ctx, `INSERT INTO media DEFAULT VALUES RETURNING id`).Scan(&canonicalID); err != nil {
			return 0, nil, err
		}
	} else if len(distinctIDs) > 1 {
		for mid := range distinctIDs {
			if mid == canonicalID {
				continue
			}
			if _, err := tx.Exec(ctx, `UPDATE comments SET media_id = $1 WHERE media_id = $2`, canonicalID, mid); err != nil {
				return 0, nil, err
			}
			if _, err := tx.Exec(
				ctx,
				`DELETE FROM media_providers mp
				 WHERE mp.media_id = $2
				   AND EXISTS (
					SELECT 1 FROM media_providers c
					WHERE c.media_id = $1 AND c.provider = mp.provider AND c.external_id = mp.external_id AND c.scope = mp.scope
				   )`,
				canonicalID, mid,
			); err != nil {
				return 0, nil, err
			}
			if _, err := tx.Exec(ctx, `UPDATE media_providers SET media_id = $1 WHERE media_id = $2`, canonicalID, mid); err != nil {
				return 0, nil, err
			}
			_, _ = tx.Exec(ctx, `DELETE FROM media WHERE id = $1`, mid)
		}
	}

	for _, prov := range order {
		extID := strings.TrimSpace(providersMap[prov])
		if extID == "" {
			continue
		}
		if _, err := tx.Exec(
			ctx,
			`INSERT INTO media_providers (media_id, provider, external_id, scope)
			 VALUES ($1, $2, $3, $4)
			 ON CONFLICT (provider, external_id, scope) DO UPDATE SET media_id = EXCLUDED.media_id`,
			canonicalID, prov, extID, NormalizeScope(prov, scope),
		); err != nil {
			return 0, nil, err
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return 0, nil, err
	}
	ids, _ := GetMediaExternalIDs(ctx, pool, canonicalID)
	return canonicalID, ids, nil
}
