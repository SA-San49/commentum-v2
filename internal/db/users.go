package db

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"commentum/internal/providers"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type OwnerIdentityConfig struct {
	AniListIDs []string
	MALIDs     []string
	SIMKLIDs   []string
	DiscordIDs []string
}

var (
	ownerCfgMu sync.RWMutex
	ownerCfg   OwnerIdentityConfig
)

// SetOwnerIdentityConfig registers owner provider/Discord IDs loaded from env.
func SetOwnerIdentityConfig(cfg OwnerIdentityConfig) {
	ownerCfgMu.Lock()
	ownerCfg = cfg
	ownerCfgMu.Unlock()
}

func getOwnerIdentityConfig() OwnerIdentityConfig {
	ownerCfgMu.RLock()
	cfg := ownerCfg
	ownerCfgMu.RUnlock()
	return cfg
}

// MatchesOwnerIdentity reports whether any linked tracker or Discord ID on the profile matches env owner IDs.
func MatchesOwnerIdentity(u *UserProfile, cfg OwnerIdentityConfig) bool {
	if u == nil {
		return false
	}
	if al, ok := u.LinkedAccounts["anilist"]; ok && slices.Contains(cfg.AniListIDs, strings.TrimSpace(al.ProviderUserID)) {
		return true
	}
	if mal, ok := u.LinkedAccounts["mal"]; ok && slices.Contains(cfg.MALIDs, strings.TrimSpace(mal.ProviderUserID)) {
		return true
	}
	if simkl, ok := u.LinkedAccounts["simkl"]; ok && slices.Contains(cfg.SIMKLIDs, strings.TrimSpace(simkl.ProviderUserID)) {
		return true
	}
	if u.Discord != nil && slices.Contains(cfg.DiscordIDs, strings.TrimSpace(u.Discord.DiscordUserID)) {
		return true
	}
	return false
}

// EnsureOwnerRolesFromEnv promotes existing users matching configured env IDs to role='owner'.
func EnsureOwnerRolesFromEnv(ctx context.Context, pool *pgxpool.Pool, cfg OwnerIdentityConfig) (int64, error) {
	SetOwnerIdentityConfig(cfg)
	var updated int64

	updateProvider := func(provider string, ids []string) error {
		if len(ids) == 0 {
			return nil
		}
		tag, err := pool.Exec(
			ctx,
			`UPDATE users SET role = 'owner', updated_at = NOW()
			 WHERE role <> 'owner'
			   AND id IN (SELECT user_id FROM user_providers WHERE provider = $1 AND provider_user_id = ANY($2))`,
			provider, ids,
		)
		if err != nil {
			return err
		}
		updated += tag.RowsAffected()
		return nil
	}

	if err := updateProvider("anilist", cfg.AniListIDs); err != nil {
		return updated, err
	}
	if err := updateProvider("mal", cfg.MALIDs); err != nil {
		return updated, err
	}
	if err := updateProvider("simkl", cfg.SIMKLIDs); err != nil {
		return updated, err
	}
	if len(cfg.DiscordIDs) > 0 {
		tag, err := pool.Exec(
			ctx,
			`UPDATE users SET role = 'owner', updated_at = NOW()
			 WHERE role <> 'owner'
			   AND id IN (SELECT user_id FROM discord_links WHERE discord_user_id = ANY($1))`,
			cfg.DiscordIDs,
		)
		if err != nil {
			return updated, err
		}
		updated += tag.RowsAffected()
	}
	return updated, nil
}

var (
	ErrUserNotFound        = errors.New("user not found")
	ErrProviderConflict    = errors.New("supplied tokens belong to different existing users")
	ErrProviderAlreadyUsed = errors.New("tracker account is already linked to another user")
	ErrCannotUnlinkPrimary = errors.New("cannot unlink primary tracker")
	ErrProviderNotLinked   = errors.New("tracker is not linked to this user")
)

type LinkedProvider struct {
	Provider       string    `json:"-"`
	ProviderUserID string    `json:"tracker_user_id"`
	Username       string    `json:"username"`
	AvatarURL      *string   `json:"avatar_url,omitempty"`
	BannerURL      *string   `json:"banner_url,omitempty"`
	IsPrimary      BoolFlag  `json:"is_primary"`
	LinkedAt       time.Time `json:"linked_at"`
}

type RestrictionStatus struct {
	Banned       BoolFlag   `json:"banned"`
	BannedUntil  *time.Time `json:"banned_until,omitempty"`
	BannedReason *string    `json:"banned_reason,omitempty"`
	Muted        BoolFlag   `json:"muted"`
	MutedUntil   *time.Time `json:"muted_until,omitempty"`
	MutedReason  *string    `json:"muted_reason,omitempty"`
	Warnings     int        `json:"warnings_count"`
}

type Customizations struct {
	AvatarDecoration *string `json:"avatar_decoration,omitempty"`
	BannerTheme      *string `json:"banner_theme,omitempty"`
	NameplateTheme   *string `json:"nameplate_theme,omitempty"`
	ProfileEffectURL *string `json:"profile_effect_url,omitempty"`
}

type DiscordLinkInfo struct {
	DiscordUserID string    `json:"discord_user_id"`
	Username      string    `json:"username"`
	AvatarURL     *string   `json:"avatar_url,omitempty"`
	LinkedAt      time.Time `json:"linked_at"`
}

type UserProfile struct {
	ID                      int64                     `json:"id"`
	Username                string                    `json:"username"`
	AvatarURL               *string                   `json:"avatar_url,omitempty"`
	BannerURL               *string                   `json:"banner_url,omitempty"`
	PrimaryProvider         string                    `json:"primary_tracker"`
	Role                    string                    `json:"-"`
	RoleFlags
	Restrictions            RestrictionStatus         `json:"restrictions"`
	Customizations          Customizations            `json:"customizations"`
	UnlockedCustomizations  []string                  `json:"unlocked_customizations"`
	WatchlistCustomizations []string                  `json:"watchlist_customizations"`
	LinkedAccounts          map[string]LinkedProvider `json:"linked_accounts"`
	Discord                 *DiscordLinkInfo          `json:"discord,omitempty"`
	CreatedAt               time.Time                 `json:"created_at"`
	UpdatedAt               time.Time                 `json:"updated_at"`
}

// ResolveAndSyncUser finds or creates a single unified user for the verified
// provider accounts, syncs profile info, and links any additional providers.
func ResolveAndSyncUser(ctx context.Context, pool *pgxpool.Pool, accounts []providers.VerifiedAccount) (*UserProfile, error) {
	if len(accounts) == 0 {
		return nil, errors.New("no verified accounts supplied")
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var matchedUserID int64
	for _, acct := range accounts {
		var uid int64
		err := tx.QueryRow(
			ctx,
			`SELECT user_id FROM user_providers WHERE provider = $1 AND provider_user_id = $2`,
			acct.Provider, acct.ProviderUserID,
		).Scan(&uid)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				continue
			}
			return nil, err
		}
		if matchedUserID == 0 {
			matchedUserID = uid
		} else if matchedUserID != uid {
			return nil, ErrProviderConflict
		}
	}

	if matchedUserID == 0 {
		primary := accounts[0]
		err := tx.QueryRow(
			ctx,
			`INSERT INTO users (username, avatar_url, banner_url, primary_provider, last_seen_at)
			 VALUES ($1, NULLIF($2, ''), NULLIF($3, ''), $4, NOW())
			 RETURNING id`,
			primary.Username, primary.AvatarURL, primary.BannerURL, primary.Provider,
		).Scan(&matchedUserID)
		if err != nil {
			return nil, fmt.Errorf("insert user: %w", err)
		}

		for i, acct := range accounts {
			_, err := tx.Exec(
				ctx,
				`INSERT INTO user_providers
				 (user_id, provider, provider_user_id, provider_username, provider_avatar_url, provider_banner_url, is_primary)
				 VALUES ($1, $2, $3, $4, NULLIF($5, ''), NULLIF($6, ''), $7)`,
				matchedUserID, acct.Provider, acct.ProviderUserID, acct.Username, acct.AvatarURL, acct.BannerURL, i == 0,
			)
			if err != nil {
				if IsUniqueViolation(err) {
					return nil, ErrProviderAlreadyUsed
				}
				return nil, fmt.Errorf("insert user_provider: %w", err)
			}
		}
	} else {
		var currentPrimary string
		if err := tx.QueryRow(ctx, `SELECT primary_provider FROM users WHERE id = $1`, matchedUserID).Scan(&currentPrimary); err != nil {
			return nil, err
		}

		// Sync top-level profile only from the user's primary provider (always bump last_seen_at).
		var primaryAcct *providers.VerifiedAccount
		for i := range accounts {
			if accounts[i].Provider == currentPrimary {
				primaryAcct = &accounts[i]
				break
			}
		}

		if primaryAcct != nil {
			_, err = tx.Exec(
				ctx,
				`UPDATE users
				 SET username = $2,
				     avatar_url = COALESCE(NULLIF($3, ''), avatar_url),
				     banner_url = COALESCE(NULLIF($4, ''), banner_url),
				     last_seen_at = NOW()
				 WHERE id = $1`,
				matchedUserID, primaryAcct.Username, primaryAcct.AvatarURL, primaryAcct.BannerURL,
			)
		} else {
			_, err = tx.Exec(ctx, `UPDATE users SET last_seen_at = NOW() WHERE id = $1`, matchedUserID)
		}
		if err != nil {
			return nil, fmt.Errorf("update user profile: %w", err)
		}

		for _, acct := range accounts {
			_, err := tx.Exec(
				ctx,
				`INSERT INTO user_providers
				 (user_id, provider, provider_user_id, provider_username, provider_avatar_url, provider_banner_url, is_primary)
				 VALUES ($1, $2, $3, $4, NULLIF($5, ''), NULLIF($6, ''), FALSE)
				 ON CONFLICT (user_id, provider) DO UPDATE
				 SET provider_user_id    = EXCLUDED.provider_user_id,
				     provider_username   = EXCLUDED.provider_username,
				     provider_avatar_url = COALESCE(EXCLUDED.provider_avatar_url, user_providers.provider_avatar_url),
				     provider_banner_url = COALESCE(EXCLUDED.provider_banner_url, user_providers.provider_banner_url),
				     updated_at          = NOW()`,
				matchedUserID, acct.Provider, acct.ProviderUserID, acct.Username, acct.AvatarURL, acct.BannerURL,
			)
			if err != nil {
				if IsUniqueViolation(err) {
					return nil, ErrProviderAlreadyUsed
				}
				return nil, fmt.Errorf("upsert user_provider: %w", err)
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	return GetUserProfile(ctx, pool, matchedUserID)
}

func GetUserProfile(ctx context.Context, pool *pgxpool.Pool, userID int64) (*UserProfile, error) {
	var (
		u        UserProfile
		bannedAt *time.Time
		mutedAt  *time.Time
	)

	err := pool.QueryRow(
		ctx,
		`SELECT id, username, avatar_url, banner_url, primary_provider, role,
		        banned_at, banned_until, banned_reason,
		        muted_at, muted_until, muted_reason,
		        warnings_count,
		        avatar_decoration, banner_theme, nameplate_theme, profile_effect_url,
		        created_at, updated_at
		 FROM users
		 WHERE id = $1`,
		userID,
	).Scan(
		&u.ID, &u.Username, &u.AvatarURL, &u.BannerURL, &u.PrimaryProvider, &u.Role,
		&bannedAt, &u.Restrictions.BannedUntil, &u.Restrictions.BannedReason,
		&mutedAt, &u.Restrictions.MutedUntil, &u.Restrictions.MutedReason,
		&u.Restrictions.Warnings,
		&u.Customizations.AvatarDecoration, &u.Customizations.BannerTheme,
		&u.Customizations.NameplateTheme, &u.Customizations.ProfileEffectURL,
		&u.CreatedAt, &u.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUserNotFound
		}
		return nil, err
	}

	u.RoleFlags = ResolveRoleFlags(u.Role)
	now := time.Now()
	u.Restrictions.Banned = BoolFlag(isActiveRestriction(bannedAt, u.Restrictions.BannedUntil, now))
	if !u.Restrictions.Banned {
		u.Restrictions.BannedUntil = nil
		u.Restrictions.BannedReason = nil
	}
	u.Restrictions.Muted = BoolFlag(isActiveRestriction(mutedAt, u.Restrictions.MutedUntil, now))
	if !u.Restrictions.Muted {
		u.Restrictions.MutedUntil = nil
		u.Restrictions.MutedReason = nil
	}

	rows, err := pool.Query(
		ctx,
		`SELECT provider, provider_user_id, provider_username, provider_avatar_url, provider_banner_url, is_primary, linked_at
		 FROM user_providers
		 WHERE user_id = $1
		 ORDER BY is_primary DESC, provider ASC`,
		userID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	u.LinkedAccounts = make(map[string]LinkedProvider)
	for rows.Next() {
		var lp LinkedProvider
		if err := rows.Scan(
			&lp.Provider, &lp.ProviderUserID, &lp.Username,
			&lp.AvatarURL, &lp.BannerURL, &lp.IsPrimary, &lp.LinkedAt,
		); err != nil {
			return nil, err
		}
		u.LinkedAccounts[lp.Provider] = lp
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	var dl DiscordLinkInfo
	if derr := pool.QueryRow(
		ctx,
		`SELECT discord_user_id, discord_username, discord_avatar, created_at
		 FROM discord_links WHERE user_id = $1`,
		userID,
	).Scan(&dl.DiscordUserID, &dl.Username, &dl.AvatarURL, &dl.LinkedAt); derr == nil {
		u.Discord = &dl
	}

	if u.Role != "owner" && MatchesOwnerIdentity(&u, getOwnerIdentityConfig()) {
		_, _ = pool.Exec(ctx, `UPDATE users SET role = 'owner', updated_at = NOW() WHERE id = $1 AND role <> 'owner'`, userID)
		u.Role = "owner"
		u.RoleFlags = ResolveRoleFlags("owner")
	}

	unlocked, err := loadUserCustomizationIDs(ctx, pool, `SELECT customization_id FROM user_unlocked_customizations WHERE user_id = $1 ORDER BY unlocked_at DESC`, userID)
	if err != nil {
		return nil, err
	}
	u.UnlockedCustomizations = unlocked

	watchlist, err := loadUserCustomizationIDs(ctx, pool, `SELECT customization_id FROM user_customization_watchlist WHERE user_id = $1 ORDER BY created_at DESC`, userID)
	if err != nil {
		return nil, err
	}
	u.WatchlistCustomizations = watchlist

	return &u, nil
}

func loadUserCustomizationIDs(ctx context.Context, pool *pgxpool.Pool, query string, userID int64) ([]string, error) {
	rows, err := pool.Query(ctx, query, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	ids := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func LinkProvider(ctx context.Context, pool *pgxpool.Pool, userID int64, acct providers.VerifiedAccount) (*UserProfile, error) {
	_, err := pool.Exec(
		ctx,
		`INSERT INTO user_providers
		 (user_id, provider, provider_user_id, provider_username, provider_avatar_url, provider_banner_url, is_primary)
		 VALUES ($1, $2, $3, $4, NULLIF($5, ''), NULLIF($6, ''), FALSE)
		 ON CONFLICT (user_id, provider) DO UPDATE
		 SET provider_user_id    = EXCLUDED.provider_user_id,
		     provider_username   = EXCLUDED.provider_username,
		     provider_avatar_url = COALESCE(EXCLUDED.provider_avatar_url, user_providers.provider_avatar_url),
		     provider_banner_url = COALESCE(EXCLUDED.provider_banner_url, user_providers.provider_banner_url),
		     updated_at          = NOW()`,
		userID, acct.Provider, acct.ProviderUserID, acct.Username, acct.AvatarURL, acct.BannerURL,
	)
	if err != nil {
		if IsUniqueViolation(err) {
			return nil, ErrProviderAlreadyUsed
		}
		return nil, err
	}
	return GetUserProfile(ctx, pool, userID)
}

func SaveTrackerToken(ctx context.Context, pool *pgxpool.Pool, userID int64, tracker, encToken string) error {
	if encToken == "" {
		return nil
	}
	_, err := pool.Exec(
		ctx,
		`UPDATE user_providers SET token_enc = $3 WHERE user_id = $1 AND provider = $2`,
		userID, tracker, encToken,
	)
	return err
}

func UnlinkProvider(ctx context.Context, pool *pgxpool.Pool, userID int64, provider string) (*UserProfile, error) {
	var isPrimary bool
	err := pool.QueryRow(
		ctx,
		`SELECT is_primary FROM user_providers WHERE user_id = $1 AND provider = $2`,
		userID, provider,
	).Scan(&isPrimary)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrProviderNotLinked
		}
		return nil, err
	}
	if isPrimary {
		return nil, ErrCannotUnlinkPrimary
	}

	if _, err := pool.Exec(
		ctx,
		`DELETE FROM user_providers WHERE user_id = $1 AND provider = $2`,
		userID, provider,
	); err != nil {
		return nil, err
	}
	return GetUserProfile(ctx, pool, userID)
}

func isActiveRestriction(startedAt, until *time.Time, now time.Time) bool {
	if startedAt == nil {
		return false
	}
	return until == nil || until.After(now)
}

func ResolveUserIDByTracker(ctx context.Context, pool *pgxpool.Pool, tracker, externalID string) (int64, error) {
	norm, ok := providers.NormalizeProvider(tracker)
	if !ok {
		return 0, providers.ErrUnsupportedProvider
	}
	ext := strings.TrimSpace(externalID)
	if ext == "" {
		return 0, ErrUserNotFound
	}
	var uid int64
	err := pool.QueryRow(
		ctx,
		`SELECT user_id FROM user_providers WHERE provider = $1 AND provider_user_id = $2`,
		norm, ext,
	).Scan(&uid)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return 0, ErrUserNotFound
		}
		return 0, err
	}
	return uid, nil
}

func ResolveBatchUserIDsByTracker(ctx context.Context, pool *pgxpool.Pool, tracker string, externalIDs []string) (map[string]int64, error) {
	norm, ok := providers.NormalizeProvider(tracker)
	if !ok {
		return nil, providers.ErrUnsupportedProvider
	}
	cleaned := make([]string, 0, len(externalIDs))
	for _, id := range externalIDs {
		if t := strings.TrimSpace(id); t != "" {
			cleaned = append(cleaned, t)
		}
	}
	if len(cleaned) == 0 {
		return map[string]int64{}, nil
	}
	rows, err := pool.Query(
		ctx,
		`SELECT provider_user_id, user_id FROM user_providers WHERE provider = $1 AND provider_user_id = ANY($2)`,
		norm, cleaned,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make(map[string]int64, len(cleaned))
	for rows.Next() {
		var ext string
		var uid int64
		if err := rows.Scan(&ext, &uid); err != nil {
			return nil, err
		}
		out[ext] = uid
	}
	return out, rows.Err()
}
