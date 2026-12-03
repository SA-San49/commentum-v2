package db

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrClientNotFound   = errors.New("client not found")
	ErrClientSlugExists = errors.New("client slug already exists")
)

type Client struct {
	ID             int64     `json:"id"`
	OwnerUserID    int64     `json:"owner_user_id"`
	Name           string    `json:"name"`
	Slug           string    `json:"slug"`
	Description    *string   `json:"description,omitempty"`
	WebsiteURL     *string   `json:"website_url"`
	IconURL        *string   `json:"icon_url,omitempty"`
	Platform       string    `json:"platform"`
	SecretPrefix   string    `json:"secret_prefix"`
	Status         string    `json:"status"`
	RateLimitRPM   int       `json:"rate_limit_rpm"`
	AllowedOrigins []string  `json:"allowed_origins"`
	CreatedAt      time.Time `json:"created_at"`
	UpdatedAt      time.Time `json:"updated_at"`

	APIToken   string `json:"-"`
	SecretHash string `json:"-"`
}

type CreateClientParams struct {
	OwnerUserID    int64
	Name           string
	Slug           string
	Description    string
	WebsiteURL     string
	IconURL        string
	Platform       string
	SecretHash     string
	SecretPrefix   string
	AllowedOrigins []string
}

func CreateClient(ctx context.Context, pool *pgxpool.Pool, p CreateClientParams) (*Client, error) {
	if p.AllowedOrigins == nil {
		p.AllowedOrigins = []string{}
	}

	var c Client
	err := pool.QueryRow(
		ctx,
		`INSERT INTO clients
		 (owner_user_id, name, slug, description, website_url, icon_url, platform, secret_hash, secret_prefix, allowed_origins)
		 VALUES ($1, $2, $3, NULLIF($4, ''), NULLIF($5, ''), NULLIF($6, ''), $7, $8, $9, $10)
		 RETURNING id, owner_user_id, name, slug, description, website_url, icon_url, platform,
		           secret_prefix, status, rate_limit_rpm, allowed_origins, created_at, updated_at`,
		p.OwnerUserID, p.Name, p.Slug, p.Description, p.WebsiteURL, p.IconURL,
		p.Platform, p.SecretHash, p.SecretPrefix, p.AllowedOrigins,
	).Scan(
		&c.ID, &c.OwnerUserID, &c.Name, &c.Slug, &c.Description, &c.WebsiteURL, &c.IconURL, &c.Platform,
		&c.SecretPrefix, &c.Status, &c.RateLimitRPM, &c.AllowedOrigins, &c.CreatedAt, &c.UpdatedAt,
	)
	if err != nil {
		if IsUniqueViolation(err) {
			return nil, ErrClientSlugExists
		}
		return nil, err
	}
	return &c, nil
}

func GetClientByID(ctx context.Context, pool *pgxpool.Pool, clientID int64) (*Client, error) {
	var c Client
	err := pool.QueryRow(
		ctx,
		`SELECT id, COALESCE(owner_user_id, 0), name, slug, description, website_url, icon_url, platform,
		        COALESCE(api_token, ''), secret_hash, secret_prefix, status, rate_limit_rpm, allowed_origins, created_at, updated_at
		 FROM clients
		 WHERE id = $1`,
		clientID,
	).Scan(
		&c.ID, &c.OwnerUserID, &c.Name, &c.Slug, &c.Description, &c.WebsiteURL, &c.IconURL, &c.Platform,
		&c.APIToken, &c.SecretHash, &c.SecretPrefix, &c.Status, &c.RateLimitRPM, &c.AllowedOrigins, &c.CreatedAt, &c.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrClientNotFound
		}
		return nil, err
	}
	return &c, nil
}

func GetClientByAPIToken(ctx context.Context, pool *pgxpool.Pool, apiToken string) (*Client, error) {
	var c Client
	err := pool.QueryRow(
		ctx,
		`SELECT id, COALESCE(owner_user_id, 0), name, slug, description, website_url, icon_url, platform,
		        COALESCE(api_token, ''), secret_hash, secret_prefix, status, rate_limit_rpm, allowed_origins, created_at, updated_at
		 FROM clients
		 WHERE api_token = $1`,
		apiToken,
	).Scan(
		&c.ID, &c.OwnerUserID, &c.Name, &c.Slug, &c.Description, &c.WebsiteURL, &c.IconURL, &c.Platform,
		&c.APIToken, &c.SecretHash, &c.SecretPrefix, &c.Status, &c.RateLimitRPM, &c.AllowedOrigins, &c.CreatedAt, &c.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrClientNotFound
		}
		return nil, err
	}
	return &c, nil
}

func ListClientsByOwner(ctx context.Context, pool *pgxpool.Pool, ownerUserID int64) ([]Client, error) {
	rows, err := pool.Query(
		ctx,
		`SELECT id, owner_user_id, name, slug, description, website_url, icon_url, platform,
		        secret_prefix, status, rate_limit_rpm, allowed_origins, created_at, updated_at
		 FROM clients
		 WHERE owner_user_id = $1
		 ORDER BY created_at DESC`,
		ownerUserID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	clients := make([]Client, 0)
	for rows.Next() {
		var c Client
		if err := rows.Scan(
			&c.ID, &c.OwnerUserID, &c.Name, &c.Slug, &c.Description, &c.WebsiteURL, &c.IconURL, &c.Platform,
			&c.SecretPrefix, &c.Status, &c.RateLimitRPM, &c.AllowedOrigins, &c.CreatedAt, &c.UpdatedAt,
		); err != nil {
			return nil, err
		}
		clients = append(clients, c)
	}
	return clients, rows.Err()
}

type UpdateClientParams struct {
	Name           *string
	Description    *string
	WebsiteURL     *string
	IconURL        *string
	Platform       *string
	AllowedOrigins []string
}

func UpdateClient(ctx context.Context, pool *pgxpool.Pool, clientID int64, p UpdateClientParams) (*Client, error) {
	var c Client
	err := pool.QueryRow(
		ctx,
		`UPDATE clients
		 SET name            = COALESCE($2, name),
		     description     = COALESCE($3, description),
		     website_url     = COALESCE($4, website_url),
		     icon_url        = COALESCE($5, icon_url),
		     platform        = COALESCE($6, platform),
		     allowed_origins = COALESCE($7, allowed_origins)
		 WHERE id = $1
		 RETURNING id, owner_user_id, name, slug, description, website_url, icon_url, platform,
		           secret_prefix, status, rate_limit_rpm, allowed_origins, created_at, updated_at`,
		clientID, p.Name, p.Description, p.WebsiteURL, p.IconURL, p.Platform, p.AllowedOrigins,
	).Scan(
		&c.ID, &c.OwnerUserID, &c.Name, &c.Slug, &c.Description, &c.WebsiteURL, &c.IconURL, &c.Platform,
		&c.SecretPrefix, &c.Status, &c.RateLimitRPM, &c.AllowedOrigins, &c.CreatedAt, &c.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrClientNotFound
		}
		return nil, err
	}
	return &c, nil
}

type ClientOwnerInfo struct {
	ID              int64                     `json:"id"`
	Username        string                    `json:"username"`
	AvatarURL       *string                   `json:"avatar_url,omitempty"`
	Role            string                    `json:"role"`
	PrimaryProvider string                    `json:"primary_provider"`
	LinkedAccounts  map[string]LinkedProvider `json:"linked_accounts"`
}

type AdminClientEntry struct {
	Client
	CommentCount       int64           `json:"comment_count"`
	ActiveSessionCount int64           `json:"active_session_count"`
	Owner              ClientOwnerInfo `json:"owner"`
}

// ListAllClientsWithOwners returns all registered clients across all developers
// alongside each owner's user profile, linked tracker accounts, and usage counts.
func ListAllClientsWithOwners(ctx context.Context, pool *pgxpool.Pool, statusFilter string, page, limit int) ([]AdminClientEntry, int, error) {
	var total int
	if err := pool.QueryRow(
		ctx,
		`SELECT COUNT(*) FROM clients WHERE ($1 = '' OR status = $1)`,
		statusFilter,
	).Scan(&total); err != nil {
		return nil, 0, err
	}

	offset := (page - 1) * limit
	rows, err := pool.Query(
		ctx,
		`SELECT c.id, c.owner_user_id, c.name, c.slug, c.description, c.website_url, c.icon_url, c.platform,
		        c.secret_prefix, c.status, c.rate_limit_rpm, c.allowed_origins, c.created_at, c.updated_at,
		        u.username, u.avatar_url, u.role, u.primary_provider,
		        (SELECT COUNT(*) FROM comments cm WHERE cm.client_id = c.id AND cm.deleted_at IS NULL) AS comment_count,
		        (SELECT COUNT(*) FROM user_sessions s WHERE s.client_id = c.id AND s.revoked_at IS NULL AND s.expires_at > NOW()) AS active_session_count
		 FROM clients c
		 JOIN users u ON u.id = c.owner_user_id
		 WHERE ($1 = '' OR c.status = $1)
		 ORDER BY c.created_at DESC
		 LIMIT $2 OFFSET $3`,
		statusFilter, limit, offset,
	)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	list := make([]AdminClientEntry, 0)
	ownerIDSet := make(map[int64]struct{})
	for rows.Next() {
		var e AdminClientEntry
		if err := rows.Scan(
			&e.ID, &e.OwnerUserID, &e.Name, &e.Slug, &e.Description, &e.WebsiteURL, &e.IconURL, &e.Platform,
			&e.SecretPrefix, &e.Status, &e.RateLimitRPM, &e.AllowedOrigins, &e.CreatedAt, &e.UpdatedAt,
			&e.Owner.Username, &e.Owner.AvatarURL, &e.Owner.Role, &e.Owner.PrimaryProvider,
			&e.CommentCount, &e.ActiveSessionCount,
		); err != nil {
			return nil, 0, err
		}
		e.Owner.ID = e.OwnerUserID
		e.Owner.LinkedAccounts = make(map[string]LinkedProvider)
		ownerIDSet[e.OwnerUserID] = struct{}{}
		list = append(list, e)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}

	if len(ownerIDSet) > 0 {
		ids := make([]int64, 0, len(ownerIDSet))
		for id := range ownerIDSet {
			ids = append(ids, id)
		}
		pRows, err := pool.Query(
			ctx,
			`SELECT user_id, provider, provider_user_id, provider_username, provider_avatar_url, provider_banner_url, is_primary, linked_at
			 FROM user_providers
			 WHERE user_id = ANY($1)
			 ORDER BY is_primary DESC, provider ASC`,
			ids,
		)
		if err != nil {
			return nil, 0, err
		}
		defer pRows.Close()

		byOwner := make(map[int64]map[string]LinkedProvider, len(ids))
		for pRows.Next() {
			var uid int64
			var lp LinkedProvider
			if err := pRows.Scan(
				&uid, &lp.Provider, &lp.ProviderUserID, &lp.Username,
				&lp.AvatarURL, &lp.BannerURL, &lp.IsPrimary, &lp.LinkedAt,
			); err != nil {
				return nil, 0, err
			}
			if byOwner[uid] == nil {
				byOwner[uid] = make(map[string]LinkedProvider)
			}
			byOwner[uid][lp.Provider] = lp
		}
		if err := pRows.Err(); err != nil {
			return nil, 0, err
		}

		for i := range list {
			if m, ok := byOwner[list[i].OwnerUserID]; ok {
				list[i].Owner.LinkedAccounts = m
			}
		}
	}

	return list, total, nil
}

func AdminUpdateClient(ctx context.Context, pool *pgxpool.Pool, clientID int64, status *string, rateLimitRPM *int) (*Client, error) {
	var c Client
	err := pool.QueryRow(
		ctx,
		`UPDATE clients
		 SET status         = COALESCE($2, status),
		     rate_limit_rpm = COALESCE($3, rate_limit_rpm)
		 WHERE id = $1
		 RETURNING id, owner_user_id, name, slug, description, website_url, icon_url, platform,
		           secret_prefix, status, rate_limit_rpm, allowed_origins, created_at, updated_at`,
		clientID, status, rateLimitRPM,
	).Scan(
		&c.ID, &c.OwnerUserID, &c.Name, &c.Slug, &c.Description, &c.WebsiteURL, &c.IconURL, &c.Platform,
		&c.SecretPrefix, &c.Status, &c.RateLimitRPM, &c.AllowedOrigins, &c.CreatedAt, &c.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrClientNotFound
		}
		return nil, err
	}
	return &c, nil
}

func RotateClientSecret(ctx context.Context, pool *pgxpool.Pool, clientID int64, newHash, newPrefix string) (*Client, error) {
	var c Client
	err := pool.QueryRow(
		ctx,
		`UPDATE clients
		 SET secret_hash = $2, secret_prefix = $3
		 WHERE id = $1
		 RETURNING id, owner_user_id, name, slug, description, website_url, icon_url, platform,
		           secret_prefix, status, rate_limit_rpm, allowed_origins, created_at, updated_at`,
		clientID, newHash, newPrefix,
	).Scan(
		&c.ID, &c.OwnerUserID, &c.Name, &c.Slug, &c.Description, &c.WebsiteURL, &c.IconURL, &c.Platform,
		&c.SecretPrefix, &c.Status, &c.RateLimitRPM, &c.AllowedOrigins, &c.CreatedAt, &c.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrClientNotFound
		}
		return nil, err
	}
	return &c, nil
}

const (
	DefaultClientSlug = "public-default"
	DevPortalSlug     = "dev-portal"
	DantotsuSyncSlug  = "dantotsu-sync"
)

// EnsureDefaultClient ensures an active client with an api_token string exists
// so callers can omit X-Api-Token when API_TOKEN is configured.
func EnsureDefaultClient(ctx context.Context, pool *pgxpool.Pool, preferredToken string) (*Client, error) {
	preferredToken = strings.TrimSpace(preferredToken)
	if preferredToken != "" {
		c, err := GetClientByAPIToken(ctx, pool, preferredToken)
		if err == nil && c.Status == "active" {
			return c, nil
		}
		if err != nil && !errors.Is(err, ErrClientNotFound) {
			return nil, err
		}
	} else {
		var c Client
		err := pool.QueryRow(
			ctx,
			`SELECT id, COALESCE(owner_user_id, 0), name, slug, description, website_url, icon_url, platform,
			        COALESCE(api_token, ''), secret_hash, secret_prefix, status, rate_limit_rpm, allowed_origins, created_at, updated_at
			 FROM clients
			 WHERE status = 'active' AND api_token IS NOT NULL AND api_token <> ''
			 ORDER BY id ASC LIMIT 1`,
		).Scan(
			&c.ID, &c.OwnerUserID, &c.Name, &c.Slug, &c.Description, &c.WebsiteURL, &c.IconURL, &c.Platform,
			&c.APIToken, &c.SecretHash, &c.SecretPrefix, &c.Status, &c.RateLimitRPM, &c.AllowedOrigins, &c.CreatedAt, &c.UpdatedAt,
		)
		if err == nil {
			return &c, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
	}

	var c Client
	err := pool.QueryRow(
		ctx,
		`INSERT INTO clients (owner_user_id, name, slug, description, website_url, platform, api_token, secret_hash, secret_prefix, status)
		 VALUES (
		   NULL, 'Commentum Public', $1, 'Default public client for Commentum API', 'https://commentum.app', 'other',
		   COALESCE(NULLIF($2, ''), 'cmt_' || encode(gen_random_bytes(24), 'hex')),
		   'public-default', 'pub_def', 'active'
		 )
		 ON CONFLICT (slug) DO UPDATE SET
		   api_token = COALESCE(NULLIF($2, ''), clients.api_token),
		   status = 'active'
		 RETURNING id, COALESCE(owner_user_id, 0), name, slug, description, website_url, icon_url, platform,
		           COALESCE(api_token, ''), secret_hash, secret_prefix, status, rate_limit_rpm, allowed_origins, created_at, updated_at`,
		DefaultClientSlug, preferredToken,
	).Scan(
		&c.ID, &c.OwnerUserID, &c.Name, &c.Slug, &c.Description, &c.WebsiteURL, &c.IconURL, &c.Platform,
		&c.APIToken, &c.SecretHash, &c.SecretPrefix, &c.Status, &c.RateLimitRPM, &c.AllowedOrigins, &c.CreatedAt, &c.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	return &c, nil
}

// EnsureDevPortalClient ensures the first-party developer portal client row exists and returns its numeric ID.
func EnsureDevPortalClient(ctx context.Context, pool *pgxpool.Pool, fallbackOwnerID int64) (int64, error) {
	return EnsureSystemClientBySlug(
		ctx, pool,
		DevPortalSlug,
		"Commentum Developer Portal",
		"First-party client for developer site login and app management",
		"web",
		"sys_dev",
		fallbackOwnerID,
	)
}

func EnsureSystemClientBySlug(ctx context.Context, pool *pgxpool.Pool, slug, name, desc, platform, secretPrefix string, fallbackOwnerID int64) (int64, error) {
	var id int64
	err := pool.QueryRow(ctx, `SELECT id FROM clients WHERE slug = $1`, slug).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return 0, err
	}

	err = pool.QueryRow(
		ctx,
		`INSERT INTO clients (owner_user_id, name, slug, description, platform, secret_hash, secret_prefix, status)
		 VALUES ($1, $2, $3, $4, $5, 'system-internal', $6, 'active')
		 ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug
		 RETURNING id`,
		fallbackOwnerID, name, slug, desc, platform, secretPrefix,
	).Scan(&id)
	return id, err
}

func DeleteClient(ctx context.Context, pool *pgxpool.Pool, clientID int64) error {
	res, err := pool.Exec(ctx, `DELETE FROM clients WHERE id = $1`, clientID)
	if err != nil {
		return err
	}
	if res.RowsAffected() == 0 {
		return ErrClientNotFound
	}
	return nil
}
