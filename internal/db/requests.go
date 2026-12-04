package db

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrRequestNotFound      = errors.New("access request not found")
	ErrPendingRequestExists = errors.New("you already have a pending request of this type")
	ErrInvalidRequestState  = errors.New("access request is already reviewed")
	ErrAlreadyHasRole       = errors.New("you already have this role or higher")
)

type AccessRequest struct {
	ID               int64      `json:"id"`
	UserID           int64      `json:"user_id"`
	Username         string     `json:"username"`
	AvatarURL        *string    `json:"avatar_url,omitempty"`
	UserRole         string     `json:"-"`
	RoleFlags
	RequestType      string     `json:"request_type"`
	Status           string     `json:"status"`
	AppName          *string    `json:"app_name,omitempty"`
	AppSlug          *string    `json:"app_slug,omitempty"`
	AppDescription   *string    `json:"app_description,omitempty"`
	AppWebsiteURL    *string    `json:"app_website_url,omitempty"`
	AppPlatform      *string    `json:"app_platform,omitempty"`
	ExpectedRPM      int        `json:"expected_rpm"`
	RequestedRole    *string    `json:"requested_role,omitempty"`
	Reason           string     `json:"reason"`
	Experience       *string    `json:"experience,omitempty"`
	Contact          *string    `json:"contact,omitempty"`
	DiscordServerID  *string    `json:"discord_server_id,omitempty"`
	CreatedClientID  *int64     `json:"created_client_id,omitempty"`
	ReviewedBy       *int64     `json:"reviewed_by,omitempty"`
	ReviewerName     *string    `json:"reviewer_username,omitempty"`
	ReviewedAt       *time.Time `json:"reviewed_at,omitempty"`
	ReviewNotes      *string    `json:"review_notes,omitempty"`
	DiscordGuildID   *string    `json:"-"`
	DiscordChannelID *string    `json:"-"`
	DiscordMessageID *string    `json:"-"`
	CreatedAt        time.Time  `json:"created_at"`
	UpdatedAt        time.Time  `json:"updated_at"`
}

type CreateAccessRequestParams struct {
	UserID         int64
	CurrentRole    string
	RequestType    string
	AppName        string
	AppSlug        string
	AppDescription string
	AppWebsiteURL  string
	AppPlatform    string
	ExpectedRPM    int
	RequestedRole  string
	Reason          string
	Experience      string
	Contact         string
	DiscordServerID string
}

func CanReviewAccessRequest(actorRole, reqType, requestedRole string) bool {
	switch reqType {
	case "client_app":
		return RoleRank(actorRole) >= RoleRank("admin")
	case "role_access":
		switch requestedRole {
		case "moderator":
			return RoleRank(actorRole) >= RoleRank("admin")
		case "admin":
			return RoleRank(actorRole) >= RoleRank("super_admin")
		case "super_admin":
			return actorRole == "owner"
		}
	}
	return false
}

func CreateAccessRequest(ctx context.Context, pool *pgxpool.Pool, p CreateAccessRequestParams) (*AccessRequest, error) {
	if p.RequestType == "role_access" {
		if RoleRank(p.CurrentRole) >= RoleRank(p.RequestedRole) {
			return nil, ErrAlreadyHasRole
		}
	}
	if p.RequestType == "client_app" && p.AppSlug != "" {
		var exists bool
		if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM clients WHERE slug = $1)`, p.AppSlug).Scan(&exists); err != nil {
			return nil, err
		}
		if exists {
			return nil, ErrClientSlugExists
		}
	}
	if p.ExpectedRPM <= 0 {
		p.ExpectedRPM = 10000
	}

	var id int64
	err := pool.QueryRow(
		ctx,
		`INSERT INTO access_requests (
			user_id, request_type, app_name, app_slug, app_description, app_website_url, app_platform, expected_rpm,
			requested_role, reason, experience, contact, discord_server_id
		)
		VALUES (
			$1, $2, NULLIF($3, ''), NULLIF($4, ''), NULLIF($5, ''), NULLIF($6, ''), NULLIF($7, ''), $8,
			NULLIF($9, ''), $10, NULLIF($11, ''), NULLIF($12, ''), NULLIF($13, '')
		)
		RETURNING id`,
		p.UserID, p.RequestType, p.AppName, p.AppSlug, p.AppDescription, p.AppWebsiteURL, p.AppPlatform, p.ExpectedRPM,
		p.RequestedRole, strings.TrimSpace(p.Reason), strings.TrimSpace(p.Experience), strings.TrimSpace(p.Contact), strings.TrimSpace(p.DiscordServerID),
	).Scan(&id)
	if err != nil {
		if IsUniqueViolation(err) {
			return nil, ErrPendingRequestExists
		}
		return nil, err
	}
	return GetAccessRequestByID(ctx, pool, id)
}

func SetAccessRequestDiscordRef(ctx context.Context, pool *pgxpool.Pool, requestID int64, guildID, channelID, messageID string) error {
	_, err := pool.Exec(
		ctx,
		`UPDATE access_requests
		 SET discord_guild_id = NULLIF($2, ''),
		     discord_channel_id = NULLIF($3, ''),
		     discord_message_id = NULLIF($4, '')
		 WHERE id = $1`,
		requestID, guildID, channelID, messageID,
	)
	return err
}

const accessRequestSelectCols = `
	ar.id, ar.user_id, u.username, u.avatar_url, u.role,
	ar.request_type, ar.status,
	ar.app_name, ar.app_slug, ar.app_description, ar.app_website_url, ar.app_platform, ar.expected_rpm,
	ar.requested_role, ar.reason, ar.experience, ar.contact, ar.discord_server_id,
	ar.created_client_id, ar.reviewed_by, rev.username, ar.reviewed_at, ar.review_notes,
	ar.discord_guild_id, ar.discord_channel_id, ar.discord_message_id,
	ar.created_at, ar.updated_at
`

func scanAccessRequest(row pgx.Row) (*AccessRequest, error) {
	var r AccessRequest
	err := row.Scan(
		&r.ID, &r.UserID, &r.Username, &r.AvatarURL, &r.UserRole,
		&r.RequestType, &r.Status,
		&r.AppName, &r.AppSlug, &r.AppDescription, &r.AppWebsiteURL, &r.AppPlatform, &r.ExpectedRPM,
		&r.RequestedRole, &r.Reason, &r.Experience, &r.Contact, &r.DiscordServerID,
		&r.CreatedClientID, &r.ReviewedBy, &r.ReviewerName, &r.ReviewedAt, &r.ReviewNotes,
		&r.DiscordGuildID, &r.DiscordChannelID, &r.DiscordMessageID,
		&r.CreatedAt, &r.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	r.RoleFlags = ResolveRoleFlags(r.UserRole)
	return &r, nil
}

func GetAccessRequestByID(ctx context.Context, pool *pgxpool.Pool, id int64) (*AccessRequest, error) {
	row := pool.QueryRow(
		ctx,
		`SELECT `+accessRequestSelectCols+`
		 FROM access_requests ar
		 JOIN users u ON u.id = ar.user_id
		 LEFT JOIN users rev ON rev.id = ar.reviewed_by
		 WHERE ar.id = $1`,
		id,
	)
	r, err := scanAccessRequest(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrRequestNotFound
		}
		return nil, err
	}
	return r, nil
}

func ListUserAccessRequests(ctx context.Context, pool *pgxpool.Pool, userID int64, limit int) ([]AccessRequest, error) {
	if limit <= 0 || limit > 100 {
		limit = 25
	}
	rows, err := pool.Query(
		ctx,
		`SELECT `+accessRequestSelectCols+`
		 FROM access_requests ar
		 JOIN users u ON u.id = ar.user_id
		 LEFT JOIN users rev ON rev.id = ar.reviewed_by
		 WHERE ar.user_id = $1
		 ORDER BY ar.created_at DESC
		 LIMIT $2`,
		userID, limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]AccessRequest, 0)
	for rows.Next() {
		r, err := scanAccessRequest(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *r)
	}
	return out, rows.Err()
}

func ListAccessRequestsAdmin(ctx context.Context, pool *pgxpool.Pool, statusFilter, reqType string, page, limit int) ([]AccessRequest, int, error) {
	var total int
	if err := pool.QueryRow(
		ctx,
		`SELECT COUNT(*) FROM access_requests
		 WHERE ($1 = '' OR status = $1)
		   AND ($2 = '' OR request_type = $2)`,
		statusFilter, reqType,
	).Scan(&total); err != nil {
		return nil, 0, err
	}

	offset := (page - 1) * limit
	rows, err := pool.Query(
		ctx,
		`SELECT `+accessRequestSelectCols+`
		 FROM access_requests ar
		 JOIN users u ON u.id = ar.user_id
		 LEFT JOIN users rev ON rev.id = ar.reviewed_by
		 WHERE ($1 = '' OR ar.status = $1)
		   AND ($2 = '' OR ar.request_type = $2)
		 ORDER BY ar.created_at DESC
		 LIMIT $3 OFFSET $4`,
		statusFilter, reqType, limit, offset,
	)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	out := make([]AccessRequest, 0)
	for rows.Next() {
		r, err := scanAccessRequest(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, *r)
	}
	return out, total, rows.Err()
}

func ReviewAccessRequest(ctx context.Context, pool *pgxpool.Pool, requestID int64, actor *UserProfile, approve bool, notes, generatedAPIToken string) (*AccessRequest, *Client, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, nil, err
	}
	defer tx.Rollback(ctx)

	var (
		userID        int64
		reqType       string
		status        string
		appName       *string
		appSlug       *string
		appDesc       *string
		appWebsite    *string
		appPlatform   *string
		expectedRPM   int
		requestedRole *string
		curUserRole   string
	)
	err = tx.QueryRow(
		ctx,
		`SELECT ar.user_id, ar.request_type, ar.status,
		        ar.app_name, ar.app_slug, ar.app_description, ar.app_website_url, ar.app_platform, ar.expected_rpm,
		        ar.requested_role, u.role
		 FROM access_requests ar
		 JOIN users u ON u.id = ar.user_id
		 WHERE ar.id = $1
		 FOR UPDATE OF ar`,
		requestID,
	).Scan(
		&userID, &reqType, &status,
		&appName, &appSlug, &appDesc, &appWebsite, &appPlatform, &expectedRPM,
		&requestedRole, &curUserRole,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil, ErrRequestNotFound
		}
		return nil, nil, err
	}
	if status != "pending" {
		return nil, nil, ErrInvalidRequestState
	}

	reqRoleStr := ""
	if requestedRole != nil {
		reqRoleStr = *requestedRole
	}
	if !CanReviewAccessRequest(actor.Role, reqType, reqRoleStr) {
		return nil, nil, ErrRoleHierarchy
	}

	nextStatus := "rejected"
	var createdClient *Client
	var createdClientID *int64

	if approve {
		nextStatus = "approved"
		switch reqType {
		case "client_app":
			name := "App"
			if appName != nil && *appName != "" {
				name = *appName
			}
			slug := fmt.Sprintf("app-%d", requestID)
			if appSlug != nil && *appSlug != "" {
				slug = *appSlug
			}
			plat := "other"
			if appPlatform != nil && *appPlatform != "" {
				plat = *appPlatform
			}
			desc := ""
			if appDesc != nil {
				desc = *appDesc
			}
			web := ""
			if appWebsite != nil {
				web = *appWebsite
			}
			uid := userID
			c, err := createAppTx(ctx, tx, CreateAppParams{
				OwnerUserID:  &uid,
				Name:         name,
				Slug:         slug,
				Description:  desc,
				WebsiteURL:   web,
				Platform:     plat,
				APIToken:     generatedAPIToken,
				RateLimitRPM: expectedRPM,
			})
			if err != nil {
				return nil, nil, err
			}
			createdClient = c
			createdClientID = &c.ID
		case "role_access":
			if RoleRank(reqRoleStr) > RoleRank(curUserRole) {
				if _, err := tx.Exec(ctx, `UPDATE users SET role = $2 WHERE id = $1`, userID, reqRoleStr); err != nil {
					return nil, nil, err
				}
			}
			if _, err := tx.Exec(
				ctx,
				`INSERT INTO moderation_logs (actor_id, target_user_id, action, reason)
				 VALUES ($1, $2, $3, NULLIF($4, ''))`,
				actor.ID, userID, "approve_role_"+reqRoleStr, strings.TrimSpace(notes),
			); err != nil {
				return nil, nil, err
			}
		}
	}

	if _, err := tx.Exec(
		ctx,
		`UPDATE access_requests
		 SET status = $2,
		     created_client_id = COALESCE($3, created_client_id),
		     reviewed_by = $4,
		     reviewed_at = NOW(),
		     review_notes = NULLIF($5, '')
		 WHERE id = $1`,
		requestID, nextStatus, createdClientID, actor.ID, strings.TrimSpace(notes),
	); err != nil {
		return nil, nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, nil, err
	}

	updated, err := GetAccessRequestByID(ctx, pool, requestID)
	if err != nil {
		return nil, nil, err
	}
	return updated, createdClient, nil
}
