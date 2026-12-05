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
	ErrAlreadyPinned = errors.New("comment is already pinned")
	ErrNotPinned     = errors.New("comment is not pinned")
	ErrAlreadyLocked = errors.New("comment thread is already locked")
	ErrNotLocked     = errors.New("comment thread is not locked")
	ErrRoleHierarchy = errors.New("cannot moderate or modify a user with equal or higher role")
	ErrInvalidRole   = errors.New("invalid role")
)

var roleHierarchy = map[string]int{
	"user":        0,
	"app_owner":   0, // Non-staff app creator role: badge + infinite points + own-app announcements only
	"moderator":   1,
	"admin":       2,
	"super_admin": 3,
	"owner":       5,
}

func RoleRank(role string) int {
	return roleHierarchy[role]
}

func CanModerate(actorRole, targetRole string) bool {
	if actorRole == "owner" {
		return true
	}
	if actorRole == "user" || actorRole == "app_owner" {
		return false
	}
	return RoleRank(actorRole) > RoleRank(targetRole)
}

type ModerationLog struct {
	ID            int64           `json:"id"`
	ActorID       *int64          `json:"actor_id,omitempty"`
	ActorName     *string         `json:"actor_username,omitempty"`
	TargetUserID  *int64          `json:"target_user_id,omitempty"`
	TargetName    *string         `json:"target_username,omitempty"`
	CommentID     *int64          `json:"comment_id,omitempty"`
	Action        string          `json:"action"`
	Reason        *string         `json:"reason,omitempty"`
	DurationHours *int            `json:"duration_hours,omitempty"`
	Metadata      json.RawMessage `json:"metadata"`
	CreatedAt     time.Time       `json:"created_at"`
}

func SetCommentPinned(ctx context.Context, pool *pgxpool.Pool, commentID, actorID int64, pinned bool, reason string) (*Comment, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var curPinned, deleted bool
	err = tx.QueryRow(ctx, `SELECT pinned, deleted_at IS NOT NULL FROM comments WHERE id = $1 FOR UPDATE`, commentID).Scan(&curPinned, &deleted)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrCommentNotFound
		}
		return nil, err
	}
	if deleted {
		return nil, ErrCommentDeleted
	}
	if pinned && curPinned {
		return nil, ErrAlreadyPinned
	}
	if !pinned && !curPinned {
		return nil, ErrNotPinned
	}

	action := "pin"
	if !pinned {
		action = "unpin"
	}
	cleanReason := strings.TrimSpace(reason)

	if pinned {
		_, err = tx.Exec(
			ctx,
			`UPDATE comments
			 SET pinned = TRUE, pinned_at = NOW(), pinned_by = $2,
			     moderation_action = 'pin', moderation_reason = NULLIF($3, ''),
			     moderated_at = NOW(), moderated_by = $2
			 WHERE id = $1`,
			commentID, actorID, cleanReason,
		)
	} else {
		_, err = tx.Exec(
			ctx,
			`UPDATE comments
			 SET pinned = FALSE, pinned_at = NULL, pinned_by = NULL,
			     moderation_action = 'unpin', moderation_reason = NULLIF($3, ''),
			     moderated_at = NOW(), moderated_by = $2
			 WHERE id = $1`,
			commentID, actorID, cleanReason,
		)
	}
	if err != nil {
		return nil, err
	}

	if _, err := tx.Exec(
		ctx,
		`INSERT INTO moderation_logs (actor_id, comment_id, action, reason) VALUES ($1, $2, $3, NULLIF($4, ''))`,
		actorID, commentID, action, cleanReason,
	); err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return GetCommentByID(ctx, pool, commentID, &actorID, true)
}

func SetCommentLocked(ctx context.Context, pool *pgxpool.Pool, commentID, actorID int64, locked bool, reason string) (*Comment, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var curLocked, deleted bool
	err = tx.QueryRow(ctx, `SELECT locked, deleted_at IS NOT NULL FROM comments WHERE id = $1 FOR UPDATE`, commentID).Scan(&curLocked, &deleted)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrCommentNotFound
		}
		return nil, err
	}
	if deleted {
		return nil, ErrCommentDeleted
	}
	if locked && curLocked {
		return nil, ErrAlreadyLocked
	}
	if !locked && !curLocked {
		return nil, ErrNotLocked
	}

	action := "lock"
	if !locked {
		action = "unlock"
	}
	cleanReason := strings.TrimSpace(reason)

	if locked {
		_, err = tx.Exec(
			ctx,
			`UPDATE comments
			 SET locked = TRUE, locked_at = NOW(), locked_by = $2,
			     moderation_action = 'lock', moderation_reason = NULLIF($3, ''),
			     moderated_at = NOW(), moderated_by = $2
			 WHERE id = $1`,
			commentID, actorID, cleanReason,
		)
	} else {
		_, err = tx.Exec(
			ctx,
			`UPDATE comments
			 SET locked = FALSE, locked_at = NULL, locked_by = NULL,
			     moderation_action = 'unlock', moderation_reason = NULLIF($3, ''),
			     moderated_at = NOW(), moderated_by = $2
			 WHERE id = $1`,
			commentID, actorID, cleanReason,
		)
	}
	if err != nil {
		return nil, err
	}

	if _, err := tx.Exec(
		ctx,
		`INSERT INTO moderation_logs (actor_id, comment_id, action, reason) VALUES ($1, $2, $3, NULLIF($4, ''))`,
		actorID, commentID, action, cleanReason,
	); err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return GetCommentByID(ctx, pool, commentID, &actorID, true)
}

type WarnResult struct {
	User          *UserProfile `json:"user"`
	WarningsCount int          `json:"warnings_count"`
	AutoAction    string       `json:"auto_action,omitempty"`
}

func WarnUser(ctx context.Context, pool *pgxpool.Pool, targetUserID int64, actor *UserProfile, reason string, settings RuntimeSettings) (*WarnResult, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var targetRole string
	err = tx.QueryRow(ctx, `SELECT role FROM users WHERE id = $1 FOR UPDATE`, targetUserID).Scan(&targetRole)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUserNotFound
		}
		return nil, err
	}
	if !CanModerate(actor.Role, targetRole) {
		return nil, ErrRoleHierarchy
	}

	var newCount int
	if err := tx.QueryRow(
		ctx,
		`UPDATE users SET warnings_count = warnings_count + 1 WHERE id = $1 RETURNING warnings_count`,
		targetUserID,
	).Scan(&newCount); err != nil {
		return nil, err
	}

	cleanReason := strings.TrimSpace(reason)
	if _, err := tx.Exec(
		ctx,
		`INSERT INTO moderation_logs (actor_id, target_user_id, action, reason) VALUES ($1, $2, 'warn', NULLIF($3, ''))`,
		actor.ID, targetUserID, cleanReason,
	); err != nil {
		return nil, err
	}

	autoAction := ""
	if settings.MaxWarningsAutoBan > 0 && newCount >= settings.MaxWarningsAutoBan {
		autoReason := fmt.Sprintf("Auto-ban after %d warnings: %s", newCount, cleanReason)
		if _, err := tx.Exec(
			ctx,
			`UPDATE users SET banned_at = NOW(), banned_until = NULL, banned_by = $2, banned_reason = $3 WHERE id = $1`,
			targetUserID, actor.ID, autoReason,
		); err != nil {
			return nil, err
		}
		if _, err := tx.Exec(
			ctx,
			`INSERT INTO moderation_logs (actor_id, target_user_id, action, reason) VALUES ($1, $2, 'ban', $3)`,
			actor.ID, targetUserID, autoReason,
		); err != nil {
			return nil, err
		}
		autoAction = fmt.Sprintf("auto_banned_at_%d_warnings", newCount)
	} else if settings.MaxWarningsAutoMute > 0 && newCount >= settings.MaxWarningsAutoMute {
		hrs := settings.DefaultMuteHours
		if hrs <= 0 {
			hrs = 24
		}
		autoReason := fmt.Sprintf("Auto-mute after %d warnings: %s", newCount, cleanReason)
		if _, err := tx.Exec(
			ctx,
			`UPDATE users SET muted_at = NOW(), muted_until = NOW() + make_interval(hours => $2), muted_by = $3, muted_reason = $4 WHERE id = $1`,
			targetUserID, hrs, actor.ID, autoReason,
		); err != nil {
			return nil, err
		}
		if _, err := tx.Exec(
			ctx,
			`INSERT INTO moderation_logs (actor_id, target_user_id, action, reason, duration_hours) VALUES ($1, $2, 'mute', $3, $4)`,
			actor.ID, targetUserID, autoReason, hrs,
		); err != nil {
			return nil, err
		}
		autoAction = fmt.Sprintf("auto_muted_%dh", hrs)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	u, err := GetUserProfile(ctx, pool, targetUserID)
	if err != nil {
		return nil, err
	}
	return &WarnResult{User: u, WarningsCount: newCount, AutoAction: autoAction}, nil
}

func UnwarnUser(ctx context.Context, pool *pgxpool.Pool, targetUserID int64, actor *UserProfile, reason string) (*UserProfile, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var targetRole string
	err = tx.QueryRow(ctx, `SELECT role FROM users WHERE id = $1 FOR UPDATE`, targetUserID).Scan(&targetRole)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUserNotFound
		}
		return nil, err
	}
	if !CanModerate(actor.Role, targetRole) {
		return nil, ErrRoleHierarchy
	}

	if _, err := tx.Exec(
		ctx,
		`UPDATE users SET warnings_count = GREATEST(0, warnings_count - 1) WHERE id = $1`,
		targetUserID,
	); err != nil {
		return nil, err
	}

	if _, err := tx.Exec(
		ctx,
		`INSERT INTO moderation_logs (actor_id, target_user_id, action, reason) VALUES ($1, $2, 'unwarn', NULLIF($3, ''))`,
		actor.ID, targetUserID, strings.TrimSpace(reason),
	); err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return GetUserProfile(ctx, pool, targetUserID)
}

func MuteUser(ctx context.Context, pool *pgxpool.Pool, targetUserID int64, actor *UserProfile, durationHours int, reason string) (*UserProfile, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var targetRole string
	err = tx.QueryRow(ctx, `SELECT role FROM users WHERE id = $1 FOR UPDATE`, targetUserID).Scan(&targetRole)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUserNotFound
		}
		return nil, err
	}
	if !CanModerate(actor.Role, targetRole) {
		return nil, ErrRoleHierarchy
	}

	cleanReason := strings.TrimSpace(reason)
	if durationHours > 0 {
		_, err = tx.Exec(
			ctx,
			`UPDATE users SET muted_at = NOW(), muted_until = NOW() + make_interval(hours => $2), muted_by = $3, muted_reason = NULLIF($4, '') WHERE id = $1`,
			targetUserID, durationHours, actor.ID, cleanReason,
		)
	} else {
		_, err = tx.Exec(
			ctx,
			`UPDATE users SET muted_at = NOW(), muted_until = NULL, muted_by = $2, muted_reason = NULLIF($3, '') WHERE id = $1`,
			targetUserID, actor.ID, cleanReason,
		)
	}
	if err != nil {
		return nil, err
	}

	var durPtr *int
	if durationHours > 0 {
		durPtr = &durationHours
	}
	if _, err := tx.Exec(
		ctx,
		`INSERT INTO moderation_logs (actor_id, target_user_id, action, reason, duration_hours) VALUES ($1, $2, 'mute', NULLIF($3, ''), $4)`,
		actor.ID, targetUserID, cleanReason, durPtr,
	); err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return GetUserProfile(ctx, pool, targetUserID)
}

func UnmuteUser(ctx context.Context, pool *pgxpool.Pool, targetUserID int64, actor *UserProfile, reason string) (*UserProfile, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var targetRole string
	err = tx.QueryRow(ctx, `SELECT role FROM users WHERE id = $1 FOR UPDATE`, targetUserID).Scan(&targetRole)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUserNotFound
		}
		return nil, err
	}
	if !CanModerate(actor.Role, targetRole) {
		return nil, ErrRoleHierarchy
	}

	if _, err := tx.Exec(
		ctx,
		`UPDATE users SET muted_at = NULL, muted_until = NULL, muted_by = NULL, muted_reason = NULL WHERE id = $1`,
		targetUserID,
	); err != nil {
		return nil, err
	}

	if _, err := tx.Exec(
		ctx,
		`INSERT INTO moderation_logs (actor_id, target_user_id, action, reason) VALUES ($1, $2, 'unmute', NULLIF($3, ''))`,
		actor.ID, targetUserID, strings.TrimSpace(reason),
	); err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return GetUserProfile(ctx, pool, targetUserID)
}

func BanUser(ctx context.Context, pool *pgxpool.Pool, targetUserID int64, actor *UserProfile, durationHours int, reason string, deleteAllComments bool) (*UserProfile, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var targetRole string
	err = tx.QueryRow(ctx, `SELECT role FROM users WHERE id = $1 FOR UPDATE`, targetUserID).Scan(&targetRole)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUserNotFound
		}
		return nil, err
	}
	if !CanModerate(actor.Role, targetRole) {
		return nil, ErrRoleHierarchy
	}

	cleanReason := strings.TrimSpace(reason)
	if durationHours > 0 {
		_, err = tx.Exec(
			ctx,
			`UPDATE users SET banned_at = NOW(), banned_until = NOW() + make_interval(hours => $2), banned_by = $3, banned_reason = NULLIF($4, '') WHERE id = $1`,
			targetUserID, durationHours, actor.ID, cleanReason,
		)
	} else {
		_, err = tx.Exec(
			ctx,
			`UPDATE users SET banned_at = NOW(), banned_until = NULL, banned_by = $2, banned_reason = NULLIF($3, '') WHERE id = $1`,
			targetUserID, actor.ID, cleanReason,
		)
	}
	if err != nil {
		return nil, err
	}

	// Revoke all active sessions immediately
	if _, err := tx.Exec(
		ctx,
		`UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
		targetUserID,
	); err != nil {
		return nil, err
	}

	if deleteAllComments {
		if _, err := tx.Exec(
			ctx,
			`UPDATE comments
			 SET deleted_at = COALESCE(deleted_at, NOW()),
			     deleted_by = COALESCE(deleted_by, $2),
			     moderation_action = 'ban_purge',
			     moderation_reason = NULLIF($3, ''),
			     moderated_at = NOW(),
			     moderated_by = $2
			 WHERE user_id = $1 AND deleted_at IS NULL`,
			targetUserID, actor.ID, cleanReason,
		); err != nil {
			return nil, err
		}
	}

	var durPtr *int
	if durationHours > 0 {
		durPtr = &durationHours
	}
	if _, err := tx.Exec(
		ctx,
		`INSERT INTO moderation_logs (actor_id, target_user_id, action, reason, duration_hours) VALUES ($1, $2, 'ban', NULLIF($3, ''), $4)`,
		actor.ID, targetUserID, cleanReason, durPtr,
	); err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return GetUserProfile(ctx, pool, targetUserID)
}

func UnbanUser(ctx context.Context, pool *pgxpool.Pool, targetUserID int64, actor *UserProfile, reason string) (*UserProfile, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var targetRole string
	err = tx.QueryRow(ctx, `SELECT role FROM users WHERE id = $1 FOR UPDATE`, targetUserID).Scan(&targetRole)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUserNotFound
		}
		return nil, err
	}
	if !CanModerate(actor.Role, targetRole) {
		return nil, ErrRoleHierarchy
	}

	if _, err := tx.Exec(
		ctx,
		`UPDATE users
		 SET banned_at = NULL, banned_until = NULL, banned_by = NULL, banned_reason = NULL,
		     muted_at = NULL, muted_until = NULL, muted_by = NULL, muted_reason = NULL
		 WHERE id = $1`,
		targetUserID,
	); err != nil {
		return nil, err
	}

	if _, err := tx.Exec(
		ctx,
		`INSERT INTO moderation_logs (actor_id, target_user_id, action, reason) VALUES ($1, $2, 'unban', NULLIF($3, ''))`,
		actor.ID, targetUserID, strings.TrimSpace(reason),
	); err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return GetUserProfile(ctx, pool, targetUserID)
}

func ChangeUserRole(ctx context.Context, pool *pgxpool.Pool, targetUserID int64, actor *UserProfile, newRole, reason string) (*UserProfile, error) {
	switch newRole {
	case "user", "app_owner", "moderator", "admin", "super_admin":
	default:
		return nil, ErrInvalidRole
	}

	if !CanModerate(actor.Role, newRole) && actor.Role != "owner" {
		return nil, ErrRoleHierarchy
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var currentRole string
	err = tx.QueryRow(ctx, `SELECT role FROM users WHERE id = $1 FOR UPDATE`, targetUserID).Scan(&currentRole)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUserNotFound
		}
		return nil, err
	}
	if !CanModerate(actor.Role, currentRole) {
		return nil, ErrRoleHierarchy
	}

	if _, err := tx.Exec(ctx, `UPDATE users SET role = $2 WHERE id = $1`, targetUserID, newRole); err != nil {
		return nil, err
	}

	meta, _ := json.Marshal(map[string]string{"old_role": currentRole, "new_role": newRole})
	if _, err := tx.Exec(
		ctx,
		`INSERT INTO moderation_logs (actor_id, target_user_id, action, reason, metadata) VALUES ($1, $2, 'role_change', NULLIF($3, ''), $4)`,
		actor.ID, targetUserID, strings.TrimSpace(reason), meta,
	); err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return GetUserProfile(ctx, pool, targetUserID)
}

func ListModerationLogs(ctx context.Context, pool *pgxpool.Pool, targetUserID *int64, page, limit int) ([]ModerationLog, int, error) {
	var total int
	err := pool.QueryRow(
		ctx,
		`SELECT COUNT(*) FROM moderation_logs WHERE ($1::bigint IS NULL OR target_user_id = $1)`,
		targetUserID,
	).Scan(&total)
	if err != nil {
		return nil, 0, err
	}

	offset := (page - 1) * limit
	rows, err := pool.Query(
		ctx,
		`SELECT ml.id, ml.actor_id, act.username, ml.target_user_id, tgt.username,
		        ml.comment_id, ml.action, ml.reason, ml.duration_hours, ml.metadata, ml.created_at
		 FROM moderation_logs ml
		 LEFT JOIN users act ON act.id = ml.actor_id
		 LEFT JOIN users tgt ON tgt.id = ml.target_user_id
		 WHERE ($1::bigint IS NULL OR ml.target_user_id = $1)
		 ORDER BY ml.created_at DESC
		 LIMIT $2 OFFSET $3`,
		targetUserID, limit, offset,
	)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	logs := make([]ModerationLog, 0)
	for rows.Next() {
		var l ModerationLog
		if err := rows.Scan(
			&l.ID, &l.ActorID, &l.ActorName, &l.TargetUserID, &l.TargetName,
			&l.CommentID, &l.Action, &l.Reason, &l.DurationHours, &l.Metadata, &l.CreatedAt,
		); err != nil {
			return nil, 0, err
		}
		logs = append(logs, l)
	}
	return logs, total, rows.Err()
}

type PublicUserSummary struct {
	ID              int64   `json:"id"`
	Username        string  `json:"username"`
	AvatarURL       *string `json:"avatar_url,omitempty"`
	PrimaryProvider string  `json:"primary_tracker"`
	Role            string  `json:"-"`
	RoleFlags
}

func SearchUsersPublic(ctx context.Context, pool *pgxpool.Pool, query string, limit int) ([]PublicUserSummary, error) {
	rows, err := pool.Query(
		ctx,
		`SELECT id, username, avatar_url, primary_provider, role
		 FROM users
		 WHERE lower(username) LIKE '%' || lower($1) || '%'
		   AND (banned_at IS NULL OR (banned_until IS NOT NULL AND banned_until <= NOW()))
		 ORDER BY id ASC
		 LIMIT $2`,
		strings.TrimSpace(query), limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]PublicUserSummary, 0)
	for rows.Next() {
		var u PublicUserSummary
		if err := rows.Scan(&u.ID, &u.Username, &u.AvatarURL, &u.PrimaryProvider, &u.Role); err != nil {
			return nil, err
		}
		u.RoleFlags = ResolveRoleFlags(u.Role)
		out = append(out, u)
	}
	return out, rows.Err()
}

func ListUsersAdmin(ctx context.Context, pool *pgxpool.Pool, roleFilter, search string, bannedOnly, mutedOnly *bool, page, limit int) ([]UserProfile, int, error) {
	var total int
	err := pool.QueryRow(
		ctx,
		`SELECT COUNT(*) FROM users
		 WHERE ($1 = '' OR role = $1)
		   AND ($2 = '' OR lower(username) LIKE '%' || lower($2) || '%')
		   AND ($3::bool IS NULL OR ($3 = TRUE AND banned_at IS NOT NULL AND (banned_until IS NULL OR banned_until > NOW()))
		                         OR ($3 = FALSE AND (banned_at IS NULL OR (banned_until IS NOT NULL AND banned_until <= NOW()))))
		   AND ($4::bool IS NULL OR ($4 = TRUE AND muted_at IS NOT NULL AND (muted_until IS NULL OR muted_until > NOW()))
		                         OR ($4 = FALSE AND (muted_at IS NULL OR (muted_until IS NOT NULL AND muted_until <= NOW()))))`,
		roleFilter, search, bannedOnly, mutedOnly,
	).Scan(&total)
	if err != nil {
		return nil, 0, err
	}

	offset := (page - 1) * limit
	rows, err := pool.Query(
		ctx,
		`SELECT id, username, avatar_url, banner_url, primary_provider, role,
		        banned_at, banned_until, banned_reason,
		        muted_at, muted_until, muted_reason,
		        warnings_count,
		        avatar_decoration, banner_theme, nameplate_theme, profile_effect_url,
		        created_at, updated_at
		 FROM users
		 WHERE ($1 = '' OR role = $1)
		   AND ($2 = '' OR lower(username) LIKE '%' || lower($2) || '%')
		   AND ($3::bool IS NULL OR ($3 = TRUE AND banned_at IS NOT NULL AND (banned_until IS NULL OR banned_until > NOW()))
		                         OR ($3 = FALSE AND (banned_at IS NULL OR (banned_until IS NOT NULL AND banned_until <= NOW()))))
		   AND ($4::bool IS NULL OR ($4 = TRUE AND muted_at IS NOT NULL AND (muted_until IS NULL OR muted_until > NOW()))
		                         OR ($4 = FALSE AND (muted_at IS NULL OR (muted_until IS NOT NULL AND muted_until <= NOW()))))
		 ORDER BY created_at DESC
		 LIMIT $5 OFFSET $6`,
		roleFilter, search, bannedOnly, mutedOnly, limit, offset,
	)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	now := time.Now()
	users := make([]UserProfile, 0)
	for rows.Next() {
		var u UserProfile
		var bannedAt, mutedAt *time.Time
		if err := rows.Scan(
			&u.ID, &u.Username, &u.AvatarURL, &u.BannerURL, &u.PrimaryProvider, &u.Role,
			&bannedAt, &u.Restrictions.BannedUntil, &u.Restrictions.BannedReason,
			&mutedAt, &u.Restrictions.MutedUntil, &u.Restrictions.MutedReason,
			&u.Restrictions.Warnings,
			&u.Customizations.AvatarDecoration, &u.Customizations.BannerTheme,
			&u.Customizations.NameplateTheme, &u.Customizations.ProfileEffectURL,
			&u.CreatedAt, &u.UpdatedAt,
		); err != nil {
			return nil, 0, err
		}
		u.RoleFlags = ResolveRoleFlags(u.Role)
		u.Restrictions.Banned = BoolFlag(isActiveRestriction(bannedAt, u.Restrictions.BannedUntil, now))
		u.Restrictions.Muted = BoolFlag(isActiveRestriction(mutedAt, u.Restrictions.MutedUntil, now))
		users = append(users, u)
	}
	return users, total, rows.Err()
}

func GetUserComments(ctx context.Context, pool *pgxpool.Pool, targetUserID int64, includeDeleted bool, page, limit int) ([]*Comment, int, error) {
	return GetUserCommentsFiltered(ctx, pool, targetUserID, includeDeleted, "", "", page, limit)
}

func GetUserCommentsFiltered(ctx context.Context, pool *pgxpool.Pool, targetUserID int64, includeDeleted bool, tracker, search string, page, limit int) ([]*Comment, int, error) {
	tracker = strings.ToLower(strings.TrimSpace(tracker))
	search = strings.TrimSpace(search)
	var total int
	err := pool.QueryRow(
		ctx,
		`SELECT COUNT(*) FROM comments
		 WHERE user_id = $1
		   AND ($2 OR deleted_at IS NULL)
		   AND ($3 = '' OR source_provider = $3)
		   AND ($4 = '' OR lower(content) LIKE '%' || lower($4) || '%')`,
		targetUserID, includeDeleted, tracker, search,
	).Scan(&total)
	if err != nil {
		return nil, 0, err
	}

	offset := (page - 1) * limit
	rows, err := pool.Query(
		ctx,
		`SELECT c.id, c.media_id, c.user_id, c.client_id, c.source_provider, c.parent_id, c.depth,
		        c.content, c.tag, c.labels, c.pinned, c.pinned_at, c.locked, c.locked_at,
		        c.edited_at, c.edit_count, c.deleted_at, c.moderation_action,
		        c.upvotes, c.downvotes, c.vote_score,
		        c.original_language, c.translated_content, c.translated_at,
		        c.created_at, c.updated_at,
		        u.username, u.avatar_url, u.banner_url, u.role,
		        u.avatar_decoration, u.banner_theme, u.nameplate_theme, u.profile_effect_url,
		        GREATEST(
		            (SELECT COUNT(*)::int FROM comments rc WHERE rc.parent_id = c.id AND rc.deleted_at IS NULL),
		            COALESCE((SELECT dm.dantotsu_reply_count FROM dantotsu_id_mappings dm WHERE dm.comment_id = c.id), 0)
		        ) AS reply_count,
		        NULL::smallint
		 FROM comments c
		 JOIN users u ON u.id = c.user_id
		 WHERE c.user_id = $1
		   AND ($2 OR c.deleted_at IS NULL)
		   AND ($3 = '' OR c.source_provider = $3)
		   AND ($4 = '' OR lower(c.content) LIKE '%' || lower($4) || '%')
		 ORDER BY c.created_at DESC
		 LIMIT $5 OFFSET $6`,
		targetUserID, includeDeleted, tracker, search, limit, offset,
	)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	list := make([]*Comment, 0)
	for rows.Next() {
		c, err := scanComment(rows, false, true)
		if err != nil {
			return nil, 0, err
		}
		list = append(list, c)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	if err := AttachCommentMediaIDs(ctx, pool, list); err != nil {
		return nil, 0, err
	}
	return list, total, nil
}

func CountUserLiveComments(ctx context.Context, pool *pgxpool.Pool, targetUserID int64) (int, error) {
	var cnt int
	err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM comments WHERE user_id = $1 AND deleted_at IS NULL`, targetUserID).Scan(&cnt)
	return cnt, err
}

func PurgeUserComments(ctx context.Context, pool *pgxpool.Pool, targetUserID int64, actor *UserProfile, reason string) (int64, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)

	var targetRole string
	err = tx.QueryRow(ctx, `SELECT role FROM users WHERE id = $1 FOR UPDATE`, targetUserID).Scan(&targetRole)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return 0, ErrUserNotFound
		}
		return 0, err
	}
	if !CanModerate(actor.Role, targetRole) {
		return 0, ErrRoleHierarchy
	}

	cleanReason := strings.TrimSpace(reason)
	res, err := tx.Exec(
		ctx,
		`UPDATE comments
		 SET deleted_at = NOW(),
		     deleted_by = $2,
		     moderation_action = 'mod_purge',
		     moderation_reason = NULLIF($3, ''),
		     moderated_at = NOW(),
		     moderated_by = $2
		 WHERE user_id = $1 AND deleted_at IS NULL`,
		targetUserID, actor.ID, cleanReason,
	)
	if err != nil {
		return 0, err
	}
	purged := res.RowsAffected()

	if _, err := tx.Exec(
		ctx,
		`INSERT INTO moderation_logs (actor_id, target_user_id, action, reason) VALUES ($1, $2, 'purge_comments', NULLIF($3, ''))`,
		actor.ID, targetUserID, cleanReason,
	); err != nil {
		return 0, err
	}

	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return purged, nil
}
