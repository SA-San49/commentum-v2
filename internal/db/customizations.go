package db

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrCustomizationNotFound = errors.New("customization item not found")
	ErrAlreadyUnlocked       = errors.New("customization already unlocked")
	ErrInsufficientPoints    = errors.New("insufficient points")
)

type CatalogItem struct {
	ID             string          `json:"id"`
	Type           string          `json:"type"`
	Title          string          `json:"title"`
	Category       string          `json:"category"`
	URL            string          `json:"url"`
	AssetID        *string         `json:"asset_id,omitempty"`
	Description    *string         `json:"description,omitempty"`
	Metadata       json.RawMessage `json:"metadata"`
	PointsRequired int             `json:"points_required"`
	DisplayOrder   int             `json:"display_order"`
}

func ListCustomizationsCatalog(ctx context.Context, pool *pgxpool.Pool, itemType, category, search string, page, limit int) ([]CatalogItem, int, error) {
	var total int
	err := pool.QueryRow(
		ctx,
		`SELECT COUNT(*) FROM customizations_catalog
		 WHERE is_active = TRUE
		   AND ($1 = '' OR type = $1)
		   AND ($2 = '' OR lower(category) LIKE '%' || lower($2) || '%')
		   AND ($3 = '' OR lower(title) LIKE '%' || lower($3) || '%' OR lower(COALESCE(description, '')) LIKE '%' || lower($3) || '%')`,
		itemType, category, search,
	).Scan(&total)
	if err != nil {
		return nil, 0, err
	}

	offset := (page - 1) * limit
	rows, err := pool.Query(
		ctx,
		`SELECT id, type, title, category, url, asset_id, description, metadata, points_required, display_order
		 FROM customizations_catalog
		 WHERE is_active = TRUE
		   AND ($1 = '' OR type = $1)
		   AND ($2 = '' OR lower(category) LIKE '%' || lower($2) || '%')
		   AND ($3 = '' OR lower(title) LIKE '%' || lower($3) || '%' OR lower(COALESCE(description, '')) LIKE '%' || lower($3) || '%')
		 ORDER BY display_order ASC, title ASC
		 LIMIT $4 OFFSET $5`,
		itemType, category, search, limit, offset,
	)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	items := make([]CatalogItem, 0)
	for rows.Next() {
		var it CatalogItem
		if err := rows.Scan(
			&it.ID, &it.Type, &it.Title, &it.Category, &it.URL,
			&it.AssetID, &it.Description, &it.Metadata, &it.PointsRequired, &it.DisplayOrder,
		); err != nil {
			return nil, 0, err
		}
		items = append(items, it)
	}
	return items, total, rows.Err()
}

type UpdateCustomizationsParams struct {
	AvatarDecoration *string
	BannerTheme      *string
	NameplateTheme   *string
	ProfileEffectURL *string
}

func UpdateUserCustomizations(ctx context.Context, pool *pgxpool.Pool, userID int64, p UpdateCustomizationsParams) (*Customizations, error) {
	var out Customizations
	err := pool.QueryRow(
		ctx,
		`UPDATE users
		 SET avatar_decoration  = CASE WHEN $2::text IS NULL THEN avatar_decoration WHEN $2::text = '' THEN NULL ELSE $2::text END,
		     banner_theme       = CASE WHEN $3::text IS NULL THEN banner_theme WHEN $3::text = '' THEN NULL ELSE $3::text END,
		     nameplate_theme    = CASE WHEN $4::text IS NULL THEN nameplate_theme WHEN $4::text = '' THEN NULL ELSE $4::text END,
		     profile_effect_url = CASE WHEN $5::text IS NULL THEN profile_effect_url WHEN $5::text = '' THEN NULL ELSE $5::text END
		 WHERE id = $1
		 RETURNING avatar_decoration, banner_theme, nameplate_theme, profile_effect_url`,
		userID, p.AvatarDecoration, p.BannerTheme, p.NameplateTheme, p.ProfileEffectURL,
	).Scan(&out.AvatarDecoration, &out.BannerTheme, &out.NameplateTheme, &out.ProfileEffectURL)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUserNotFound
		}
		return nil, err
	}
	return &out, nil
}

type UnlockResult struct {
	CustomizationID string   `json:"customization_id"`
	PointsSpent     int      `json:"points_spent"`
	RemainingPoints int64    `json:"remaining_points"`
	StaffFree       BoolFlag `json:"staff_free"`
}

func UnlockCustomization(ctx context.Context, pool *pgxpool.Pool, user *UserProfile, customizationID string) (*UnlockResult, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var already bool
	if err := tx.QueryRow(
		ctx,
		`SELECT EXISTS(SELECT 1 FROM user_unlocked_customizations WHERE user_id = $1 AND customization_id = $2)`,
		user.ID, customizationID,
	).Scan(&already); err != nil {
		return nil, err
	}
	if already {
		return nil, ErrAlreadyUnlocked
	}

	var pointsReq int
	err = tx.QueryRow(
		ctx,
		`SELECT points_required FROM customizations_catalog WHERE id = $1 AND is_active = TRUE`,
		customizationID,
	).Scan(&pointsReq)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrCustomizationNotFound
		}
		return nil, err
	}

	isStaff := IsStaffRole(user.Role)
	cost := pointsReq
	if isStaff {
		cost = 0
	}

	if cost > 0 {
		// Ensure up-to-date balance before spending
		summary, err := CalculateAndSaveUserPointsTx(ctx, tx, user.ID)
		if err != nil {
			return nil, err
		}
		if !summary.IsInfinite && summary.TotalPoints < int64(cost) {
			return nil, ErrInsufficientPoints
		}
		if _, err := tx.Exec(
			ctx,
			`UPDATE user_points
			 SET points_spent = points_spent + $2,
			     real_points  = real_points - $2,
			     total_points = total_points - $2
			 WHERE user_id = $1`,
			user.ID, cost,
		); err != nil {
			return nil, err
		}
	}

	if _, err := tx.Exec(
		ctx,
		`INSERT INTO user_unlocked_customizations (user_id, customization_id, points_spent)
		 VALUES ($1, $2, $3)`,
		user.ID, customizationID, cost,
	); err != nil {
		return nil, err
	}

	if _, err := tx.Exec(
		ctx,
		`DELETE FROM user_customization_watchlist WHERE user_id = $1 AND customization_id = $2`,
		user.ID, customizationID,
	); err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	summary, err := GetUserPoints(ctx, pool, user.ID, true)
	if err != nil {
		return nil, err
	}

	return &UnlockResult{
		CustomizationID: customizationID,
		PointsSpent:     cost,
		RemainingPoints: summary.TotalPoints,
		StaffFree:       BoolFlag(isStaff && pointsReq > 0),
	}, nil
}

type BatchUserCustomization struct {
	UserID         int64                     `json:"user_id"`
	Customizations Customizations            `json:"customizations"`
	Unlocked       []string                  `json:"unlocked_customizations"`
	LinkedAccounts map[string]LinkedProvider `json:"linked_accounts"`
}

func GetBatchUserCustomizations(ctx context.Context, pool *pgxpool.Pool, userIDs []int64, decorationsEnabled bool) (map[int64]BatchUserCustomization, error) {
	rows, err := pool.Query(
		ctx,
		`SELECT id, avatar_decoration, banner_theme, nameplate_theme, profile_effect_url
		 FROM users WHERE id = ANY($1)`,
		userIDs,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make(map[int64]BatchUserCustomization, len(userIDs))
	for rows.Next() {
		var uid int64
		var c Customizations
		if err := rows.Scan(&uid, &c.AvatarDecoration, &c.BannerTheme, &c.NameplateTheme, &c.ProfileEffectURL); err != nil {
			return nil, err
		}
		if !decorationsEnabled {
			c.AvatarDecoration = nil
		}
		out[uid] = BatchUserCustomization{
			UserID:         uid,
			Customizations: c,
			Unlocked:       []string{},
			LinkedAccounts: map[string]LinkedProvider{},
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Load unlocked items
	uRows, err := pool.Query(
		ctx,
		`SELECT user_id, customization_id FROM user_unlocked_customizations WHERE user_id = ANY($1) ORDER BY unlocked_at ASC`,
		userIDs,
	)
	if err != nil {
		return nil, err
	}
	defer uRows.Close()
	for uRows.Next() {
		var uid int64
		var cid string
		if err := uRows.Scan(&uid, &cid); err != nil {
			return nil, err
		}
		if entry, ok := out[uid]; ok {
			entry.Unlocked = append(entry.Unlocked, cid)
			out[uid] = entry
		}
	}
	if err := uRows.Err(); err != nil {
		return nil, err
	}

	// Load linked providers
	pRows, err := pool.Query(
		ctx,
		`SELECT user_id, provider, provider_user_id, provider_username, provider_avatar_url, provider_banner_url, is_primary, linked_at
		 FROM user_providers WHERE user_id = ANY($1) ORDER BY is_primary DESC, provider ASC`,
		userIDs,
	)
	if err != nil {
		return nil, err
	}
	defer pRows.Close()
	for pRows.Next() {
		var uid int64
		var lp LinkedProvider
		if err := pRows.Scan(&uid, &lp.Provider, &lp.ProviderUserID, &lp.Username, &lp.AvatarURL, &lp.BannerURL, &lp.IsPrimary, &lp.LinkedAt); err != nil {
			return nil, err
		}
		if entry, ok := out[uid]; ok {
			entry.LinkedAccounts[lp.Provider] = lp
			out[uid] = entry
		}
	}
	return out, pRows.Err()
}

type UserCustomizationItem struct {
	CatalogItem
	Unlocked      BoolFlag   `json:"unlocked"`
	Watchlisted   BoolFlag   `json:"watchlisted"`
	Equipped      BoolFlag   `json:"equipped"`
	PointsSpent   int        `json:"points_spent,omitempty"`
	UnlockedAt    *time.Time `json:"unlocked_at,omitempty"`
	WatchlistedAt *time.Time `json:"watchlisted_at,omitempty"`
}

type CustomizationCollectionResult struct {
	Items        []UserCustomizationItem `json:"items"`
	Total        int                     `json:"total"`
	IDs          []string                `json:"ids"`
	CountsByType map[string]int          `json:"counts_by_type"`
}

type UserCustomizationLibrary struct {
	UnlockedIDs           []string       `json:"unlocked_ids"`
	WatchlistIDs          []string       `json:"watchlist_ids"`
	OwnedCountsByType     map[string]int `json:"owned_counts_by_type"`
	WatchlistCountsByType map[string]int `json:"watchlist_counts_by_type"`
}

func isCatalogItemEquipped(equipped Customizations, it CatalogItem) bool {
	var current *string
	switch it.Type {
	case "decoration":
		current = equipped.AvatarDecoration
	case "banner":
		current = equipped.BannerTheme
	case "nameplate":
		current = equipped.NameplateTheme
	case "effect":
		current = equipped.ProfileEffectURL
	}
	if current == nil || strings.TrimSpace(*current) == "" {
		return false
	}
	v := strings.TrimSpace(*current)
	return v == it.URL || v == it.ID
}

func loadCustomizationTypeCounts(ctx context.Context, pool *pgxpool.Pool, tableName string, userID int64) (map[string]int, []string, error) {
	counts := map[string]int{}
	ids := make([]string, 0)
	query := fmt.Sprintf(
		`SELECT j.customization_id, c.type
		 FROM %s j
		 JOIN customizations_catalog c ON c.id = j.customization_id
		 WHERE j.user_id = $1 AND c.is_active = TRUE`,
		tableName,
	)
	rows, err := pool.Query(ctx, query, userID)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()

	for rows.Next() {
		var id, typ string
		if err := rows.Scan(&id, &typ); err != nil {
			return nil, nil, err
		}
		ids = append(ids, id)
		counts[typ]++
	}
	return counts, ids, rows.Err()
}

func listUserCustomizationCollection(
	ctx context.Context,
	pool *pgxpool.Pool,
	user *UserProfile,
	mode string, // "owned" or "watchlist"
	itemType, category, search string,
	page, limit int,
) (*CustomizationCollectionResult, error) {
	tableName := "user_unlocked_customizations"
	orderCol := "unlocked_at"
	if mode == "watchlist" {
		tableName = "user_customization_watchlist"
		orderCol = "created_at"
	}

	counts, ids, err := loadCustomizationTypeCounts(ctx, pool, tableName, user.ID)
	if err != nil {
		return nil, err
	}

	var total int
	countQuery := fmt.Sprintf(
		`SELECT COUNT(*)
		 FROM %s j
		 JOIN customizations_catalog c ON c.id = j.customization_id
		 WHERE j.user_id = $1 AND c.is_active = TRUE
		   AND ($2 = '' OR c.type = $2)
		   AND ($3 = '' OR lower(c.category) LIKE '%%' || lower($3) || '%%')
		   AND ($4 = '' OR lower(c.title) LIKE '%%' || lower($4) || '%%' OR lower(COALESCE(c.description, '')) LIKE '%%' || lower($4) || '%%')`,
		tableName,
	)
	if err := pool.QueryRow(ctx, countQuery, user.ID, itemType, category, search).Scan(&total); err != nil {
		return nil, err
	}

	offset := (page - 1) * limit
	selectExtras := "j.points_spent, j.unlocked_at, NULL::timestamptz AS watchlisted_at"
	if mode == "watchlist" {
		selectExtras = "0 AS points_spent, NULL::timestamptz AS unlocked_at, j.created_at AS watchlisted_at"
	}
	listQuery := fmt.Sprintf(
		`SELECT c.id, c.type, c.title, c.category, c.url, c.asset_id, c.description, c.metadata, c.points_required, c.display_order,
		        EXISTS(SELECT 1 FROM user_unlocked_customizations u WHERE u.user_id = $1 AND u.customization_id = c.id) AS is_unlocked,
		        EXISTS(SELECT 1 FROM user_customization_watchlist w WHERE w.user_id = $1 AND w.customization_id = c.id) AS is_watchlisted,
		        %s
		 FROM %s j
		 JOIN customizations_catalog c ON c.id = j.customization_id
		 WHERE j.user_id = $1 AND c.is_active = TRUE
		   AND ($2 = '' OR c.type = $2)
		   AND ($3 = '' OR lower(c.category) LIKE '%%' || lower($3) || '%%')
		   AND ($4 = '' OR lower(c.title) LIKE '%%' || lower($4) || '%%' OR lower(COALESCE(c.description, '')) LIKE '%%' || lower($4) || '%%')
		 ORDER BY j.%s DESC, c.display_order ASC, c.title ASC
		 LIMIT $5 OFFSET $6`,
		selectExtras, tableName, orderCol,
	)
	rows, err := pool.Query(ctx, listQuery, user.ID, itemType, category, search, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	items := make([]UserCustomizationItem, 0)
	for rows.Next() {
		var entry UserCustomizationItem
		var unlockedBool, watchlistedBool bool
		if err := rows.Scan(
			&entry.ID, &entry.Type, &entry.Title, &entry.Category, &entry.URL,
			&entry.AssetID, &entry.Description, &entry.Metadata, &entry.PointsRequired, &entry.DisplayOrder,
			&unlockedBool, &watchlistedBool,
			&entry.PointsSpent, &entry.UnlockedAt, &entry.WatchlistedAt,
		); err != nil {
			return nil, err
		}
		entry.Unlocked = BoolFlag(unlockedBool)
		entry.Watchlisted = BoolFlag(watchlistedBool)
		entry.Equipped = BoolFlag(isCatalogItemEquipped(user.Customizations, entry.CatalogItem))
		items = append(items, entry)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	return &CustomizationCollectionResult{
		Items:        items,
		Total:        total,
		IDs:          ids,
		CountsByType: counts,
	}, nil
}

func ListUserOwnedCustomizations(ctx context.Context, pool *pgxpool.Pool, user *UserProfile, itemType, category, search string, page, limit int) (*CustomizationCollectionResult, error) {
	return listUserCustomizationCollection(ctx, pool, user, "owned", itemType, category, search, page, limit)
}

func ListUserWatchlistCustomizations(ctx context.Context, pool *pgxpool.Pool, user *UserProfile, itemType, category, search string, page, limit int) (*CustomizationCollectionResult, error) {
	return listUserCustomizationCollection(ctx, pool, user, "watchlist", itemType, category, search, page, limit)
}

func AddCustomizationToWatchlist(ctx context.Context, pool *pgxpool.Pool, userID int64, customizationID string) (*CatalogItem, error) {
	var it CatalogItem
	err := pool.QueryRow(
		ctx,
		`SELECT id, type, title, category, url, asset_id, description, metadata, points_required, display_order
		 FROM customizations_catalog
		 WHERE id = $1 AND is_active = TRUE`,
		customizationID,
	).Scan(
		&it.ID, &it.Type, &it.Title, &it.Category, &it.URL,
		&it.AssetID, &it.Description, &it.Metadata, &it.PointsRequired, &it.DisplayOrder,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrCustomizationNotFound
		}
		return nil, err
	}

	var alreadyUnlocked bool
	if err := pool.QueryRow(
		ctx,
		`SELECT EXISTS(SELECT 1 FROM user_unlocked_customizations WHERE user_id = $1 AND customization_id = $2)`,
		userID, customizationID,
	).Scan(&alreadyUnlocked); err != nil {
		return nil, err
	}
	if alreadyUnlocked {
		return nil, ErrAlreadyUnlocked
	}

	if _, err := pool.Exec(
		ctx,
		`INSERT INTO user_customization_watchlist (user_id, customization_id)
		 VALUES ($1, $2)
		 ON CONFLICT (user_id, customization_id) DO NOTHING`,
		userID, customizationID,
	); err != nil {
		return nil, err
	}
	return &it, nil
}

func RemoveCustomizationFromWatchlist(ctx context.Context, pool *pgxpool.Pool, userID int64, customizationID string) error {
	_, err := pool.Exec(
		ctx,
		`DELETE FROM user_customization_watchlist WHERE user_id = $1 AND customization_id = $2`,
		userID, customizationID,
	)
	return err
}

func GetUserCustomizationLibrary(ctx context.Context, pool *pgxpool.Pool, userID int64) (*UserCustomizationLibrary, error) {
	ownedCounts, unlockedIDs, err := loadCustomizationTypeCounts(ctx, pool, "user_unlocked_customizations", userID)
	if err != nil {
		return nil, err
	}
	watchlistCounts, watchlistIDs, err := loadCustomizationTypeCounts(ctx, pool, "user_customization_watchlist", userID)
	if err != nil {
		return nil, err
	}
	return &UserCustomizationLibrary{
		UnlockedIDs:           unlockedIDs,
		WatchlistIDs:          watchlistIDs,
		OwnedCountsByType:     ownedCounts,
		WatchlistCountsByType: watchlistCounts,
	}, nil
}

// cleanOptionalURL trims empty strings to nil so optional URL clears cleanly.
func CleanOptionalString(s *string) *string {
	if s == nil {
		return nil
	}
	v := strings.TrimSpace(*s)
	return &v
}

var _ = time.Now
