package db

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Notification struct {
	ID          int64           `json:"id"`
	UserID      int64           `json:"user_id"`
	ClientID    *int64          `json:"-"`
	Type        string          `json:"type"`
	Title       string          `json:"title"`
	Body        string          `json:"body"`
	ActorID     *int64          `json:"actor_id,omitempty"`
	ActorName   *string         `json:"actor_username,omitempty"`
	ActorAvatar *string         `json:"actor_avatar_url,omitempty"`
	CommentID   *int64            `json:"comment_id,omitempty"`
	MediaID     *int64            `json:"-"`
	MediaIDs    map[string]string `json:"media_ids,omitempty"`
	Metadata    json.RawMessage   `json:"metadata"`
	IsRead      BoolFlag          `json:"is_read"`
	ReadAt      *time.Time        `json:"read_at,omitempty"`
	CreatedAt   time.Time         `json:"created_at"`
}

type NotificationPreferences struct {
	NotifyOnReply         BoolFlag `json:"notify_on_reply"`
	NotifyOnVote          BoolFlag `json:"notify_on_vote"`
	NotifyOnMention       BoolFlag `json:"notify_on_mention"`
	NotifyOnAnnouncement  BoolFlag `json:"notify_on_announcement"`
	NotifyOnRecentComment BoolFlag `json:"notify_on_recent_comment"`
	NotifyOnCommentDelete BoolFlag `json:"notify_on_comment_delete"`
	NotifyOnModAction     BoolFlag `json:"notify_on_mod_action"`
}

type FCMDevice struct {
	ID         int64           `json:"id"`
	ClientID   int64           `json:"-"`
	Token      string          `json:"fcm_token"`
	Platform   string          `json:"platform"`
	DeviceInfo json.RawMessage `json:"device_info,omitempty"`
	AppVersion *string         `json:"app_version,omitempty"`
	IsActive   BoolFlag        `json:"is_active"`
	LastUsedAt time.Time       `json:"last_used_at"`
	CreatedAt  time.Time       `json:"created_at"`
}

func DefaultNotificationPreferences() NotificationPreferences {
	return NotificationPreferences{
		NotifyOnReply:         true,
		NotifyOnVote:          true,
		NotifyOnMention:       true,
		NotifyOnAnnouncement:  true,
		NotifyOnRecentComment: true,
		NotifyOnCommentDelete: false,
		NotifyOnModAction:     true,
	}
}

func GetNotificationPreferences(ctx context.Context, pool *pgxpool.Pool, userID int64) (NotificationPreferences, error) {
	p := DefaultNotificationPreferences()
	err := pool.QueryRow(
		ctx,
		`SELECT notify_on_reply, notify_on_vote, notify_on_mention, notify_on_announcement,
		        notify_on_recent_comment, notify_on_comment_delete, notify_on_mod_action
		 FROM notification_preferences WHERE user_id = $1`,
		userID,
	).Scan(
		&p.NotifyOnReply, &p.NotifyOnVote, &p.NotifyOnMention, &p.NotifyOnAnnouncement,
		&p.NotifyOnRecentComment, &p.NotifyOnCommentDelete, &p.NotifyOnModAction,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return p, nil
		}
		return p, err
	}
	return p, nil
}

func UpdateNotificationPreferences(ctx context.Context, pool *pgxpool.Pool, userID int64, p NotificationPreferences) (NotificationPreferences, error) {
	_, err := pool.Exec(
		ctx,
		`INSERT INTO notification_preferences
		 (user_id, notify_on_reply, notify_on_vote, notify_on_mention, notify_on_announcement,
		  notify_on_recent_comment, notify_on_comment_delete, notify_on_mod_action)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		 ON CONFLICT (user_id) DO UPDATE
		 SET notify_on_reply          = EXCLUDED.notify_on_reply,
		     notify_on_vote           = EXCLUDED.notify_on_vote,
		     notify_on_mention        = EXCLUDED.notify_on_mention,
		     notify_on_announcement   = EXCLUDED.notify_on_announcement,
		     notify_on_recent_comment = EXCLUDED.notify_on_recent_comment,
		     notify_on_comment_delete = EXCLUDED.notify_on_comment_delete,
		     notify_on_mod_action     = EXCLUDED.notify_on_mod_action`,
		userID, p.NotifyOnReply, p.NotifyOnVote, p.NotifyOnMention, p.NotifyOnAnnouncement,
		p.NotifyOnRecentComment, p.NotifyOnCommentDelete, p.NotifyOnModAction,
	)
	return p, err
}

func RegisterFCMToken(ctx context.Context, pool *pgxpool.Pool, userID, clientID int64, token, platform, appVersion string, deviceInfo json.RawMessage) error {
	if platform == "" {
		platform = "android"
	}
	_, err := pool.Exec(
		ctx,
		`INSERT INTO fcm_tokens (user_id, client_id, fcm_token, platform, device_info, app_version, is_active, last_used_at)
		 VALUES ($1, $2, $3, $4, $5, NULLIF($6, ''), TRUE, NOW())
		 ON CONFLICT (user_id, fcm_token) DO UPDATE
		 SET client_id    = EXCLUDED.client_id,
		     platform     = EXCLUDED.platform,
		     device_info  = COALESCE(EXCLUDED.device_info, fcm_tokens.device_info),
		     app_version  = COALESCE(EXCLUDED.app_version, fcm_tokens.app_version),
		     is_active    = TRUE,
		     last_used_at = NOW()`,
		userID, clientID, token, platform, deviceInfo, appVersion,
	)
	return err
}

func UnregisterFCMToken(ctx context.Context, pool *pgxpool.Pool, userID int64, token string) error {
	_, err := pool.Exec(
		ctx,
		`UPDATE fcm_tokens SET is_active = FALSE WHERE user_id = $1 AND fcm_token = $2`,
		userID, token,
	)
	return err
}

func DeactivateFCMToken(ctx context.Context, pool *pgxpool.Pool, token string) error {
	_, err := pool.Exec(ctx, `UPDATE fcm_tokens SET is_active = FALSE WHERE fcm_token = $1`, token)
	return err
}

func ListUserFCMTokens(ctx context.Context, pool *pgxpool.Pool, userID int64) ([]FCMDevice, error) {
	rows, err := pool.Query(
		ctx,
		`SELECT id, client_id, fcm_token, platform, device_info, app_version, is_active, last_used_at, created_at
		 FROM fcm_tokens WHERE user_id = $1 ORDER BY last_used_at DESC`,
		userID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]FCMDevice, 0)
	for rows.Next() {
		var d FCMDevice
		if err := rows.Scan(&d.ID, &d.ClientID, &d.Token, &d.Platform, &d.DeviceInfo, &d.AppVersion, &d.IsActive, &d.LastUsedAt, &d.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func ListActiveFCMTokenStrings(ctx context.Context, pool *pgxpool.Pool, userID int64) ([]string, error) {
	rows, err := pool.Query(ctx, `SELECT fcm_token FROM fcm_tokens WHERE user_id = $1 AND is_active = TRUE`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var tokens []string
	for rows.Next() {
		var t string
		if err := rows.Scan(&t); err != nil {
			return nil, err
		}
		tokens = append(tokens, t)
	}
	return tokens, rows.Err()
}

type InsertNotificationParams struct {
	UserID    int64
	ClientID  *int64
	Type      string
	Title     string
	Body      string
	ActorID   *int64
	CommentID *int64
	MediaID   *int64
	Metadata  json.RawMessage
}

func InsertNotification(ctx context.Context, pool *pgxpool.Pool, p InsertNotificationParams) (int64, error) {
	meta := p.Metadata
	if len(meta) == 0 {
		meta = json.RawMessage(`{}`)
	}
	var id int64
	err := pool.QueryRow(
		ctx,
		`INSERT INTO notifications (user_id, client_id, type, title, body, actor_id, comment_id, media_id, metadata)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		 RETURNING id`,
		p.UserID, p.ClientID, p.Type, p.Title, p.Body, p.ActorID, p.CommentID, p.MediaID, meta,
	).Scan(&id)
	return id, err
}

func ListNotifications(ctx context.Context, pool *pgxpool.Pool, userID int64, types []string, unreadOnly *bool, page, limit int) ([]Notification, int, int, map[string]int, error) {
	var total int
	err := pool.QueryRow(
		ctx,
		`SELECT COUNT(*) FROM notifications
		 WHERE user_id = $1
		   AND ($2::text[] IS NULL OR cardinality($2::text[]) = 0 OR type = ANY($2::text[]))
		   AND ($3::bool IS NULL OR is_read = NOT $3)`,
		userID, types, unreadOnly,
	).Scan(&total)
	if err != nil {
		return nil, 0, 0, nil, err
	}

	offset := (page - 1) * limit
	rows, err := pool.Query(
		ctx,
		`SELECT n.id, n.user_id, n.client_id, n.type, n.title, n.body,
		        n.actor_id, act.username, act.avatar_url,
		        n.comment_id, n.media_id, n.metadata, n.is_read, n.read_at, n.created_at
		 FROM notifications n
		 LEFT JOIN users act ON act.id = n.actor_id
		 WHERE n.user_id = $1
		   AND ($2::text[] IS NULL OR cardinality($2::text[]) = 0 OR n.type = ANY($2::text[]))
		   AND ($3::bool IS NULL OR n.is_read = NOT $3)
		 ORDER BY n.created_at DESC
		 LIMIT $4 OFFSET $5`,
		userID, types, unreadOnly, limit, offset,
	)
	if err != nil {
		return nil, 0, 0, nil, err
	}
	defer rows.Close()

	list := make([]Notification, 0)
	for rows.Next() {
		var n Notification
		if err := rows.Scan(
			&n.ID, &n.UserID, &n.ClientID, &n.Type, &n.Title, &n.Body,
			&n.ActorID, &n.ActorName, &n.ActorAvatar,
			&n.CommentID, &n.MediaID, &n.Metadata, &n.IsRead, &n.ReadAt, &n.CreatedAt,
		); err != nil {
			return nil, 0, 0, nil, err
		}
		list = append(list, n)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, 0, nil, err
	}

	mediaIDs := make([]int64, 0, len(list))
	for _, n := range list {
		if n.MediaID != nil {
			mediaIDs = append(mediaIDs, *n.MediaID)
		}
	}
	byMedia, err := LoadMediaExternalIDs(ctx, pool, mediaIDs)
	if err != nil {
		return nil, 0, 0, nil, err
	}
	for i := range list {
		if list[i].MediaID != nil {
			if m := byMedia[*list[i].MediaID]; len(m) > 0 {
				list[i].MediaIDs = m
			}
		}
	}

	unreadTotal, byType, err := GetUnreadCountsByType(ctx, pool, userID)
	if err != nil {
		return nil, 0, 0, nil, err
	}

	return list, total, unreadTotal, byType, nil
}

func GetUnreadCountsByType(ctx context.Context, pool *pgxpool.Pool, userID int64) (int, map[string]int, error) {
	rows, err := pool.Query(
		ctx,
		`SELECT type, COUNT(*) FROM notifications WHERE user_id = $1 AND is_read = FALSE GROUP BY type`,
		userID,
	)
	if err != nil {
		return 0, nil, err
	}
	defer rows.Close()

	byType := make(map[string]int)
	total := 0
	for rows.Next() {
		var t string
		var cnt int
		if err := rows.Scan(&t, &cnt); err != nil {
			return 0, nil, err
		}
		byType[t] = cnt
		total += cnt
	}
	return total, byType, rows.Err()
}

func MarkNotificationRead(ctx context.Context, pool *pgxpool.Pool, userID, notificationID int64) (bool, error) {
	tag, err := pool.Exec(
		ctx,
		`UPDATE notifications SET is_read = TRUE, read_at = NOW() WHERE id = $1 AND user_id = $2 AND is_read = FALSE`,
		notificationID, userID,
	)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

func MarkAllNotificationsRead(ctx context.Context, pool *pgxpool.Pool, userID int64, types []string) (int64, error) {
	tag, err := pool.Exec(
		ctx,
		`UPDATE notifications
		 SET is_read = TRUE, read_at = NOW()
		 WHERE user_id = $1 AND is_read = FALSE
		   AND ($2::text[] IS NULL OR cardinality($2::text[]) = 0 OR type = ANY($2::text[]))`,
		userID, types,
	)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}
