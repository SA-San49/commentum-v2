package db

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrReportNotFound     = errors.New("report not found")
	ErrAlreadyReported    = errors.New("you have already reported this comment")
	ErrSelfReport         = errors.New("cannot report your own comment")
	ErrInvalidReportState = errors.New("report is already resolved")
)

type Report struct {
	ID               int64      `json:"id"`
	CommentID        int64      `json:"comment_id"`
	ReporterID       int64      `json:"reporter_id"`
	ReporterUsername string     `json:"reporter_username,omitempty"`
	ReporterAvatar   *string    `json:"reporter_avatar,omitempty"`
	Reason           string     `json:"reason"`
	Notes            *string    `json:"notes,omitempty"`
	Status           string     `json:"status"`
	ReviewedBy       *int64     `json:"reviewed_by,omitempty"`
	ReviewedAt       *time.Time `json:"reviewed_at,omitempty"`
	ReviewNotes      *string    `json:"review_notes,omitempty"`
	CreatedAt        time.Time  `json:"created_at"`
}

type ReportQueueItem struct {
	Report
	CommentContent  string            `json:"comment_content"`
	CommentDeleted  BoolFlag          `json:"comment_deleted"`
	MediaID         int64             `json:"-"`
	MediaIDs        map[string]string `json:"media_ids,omitempty"`
	AuthorID        int64             `json:"author_id"`
	AuthorUsername  string            `json:"author_username"`
	AuthorAvatarURL *string           `json:"author_avatar_url,omitempty"`
}

func CreateReport(ctx context.Context, pool *pgxpool.Pool, commentID, reporterID int64, reason, notes string, settings RuntimeSettings) (*Report, error) {
	var authorID int64
	var deletedAt *time.Time
	err := pool.QueryRow(ctx, `SELECT user_id, deleted_at FROM comments WHERE id = $1`, commentID).Scan(&authorID, &deletedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrCommentNotFound
		}
		return nil, err
	}
	if deletedAt != nil {
		return nil, ErrCommentDeleted
	}
	if authorID == reporterID {
		return nil, ErrSelfReport
	}

	// Rate-limit reports per user (minute & hour)
	var minCount, hrCount int
	var newestAt, oldestHr *time.Time
	err = pool.QueryRow(
		ctx,
		`SELECT
			COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '1 minute'),
			COUNT(*),
			MAX(created_at),
			MIN(created_at)
		 FROM reports
		 WHERE reporter_id = $1 AND created_at >= NOW() - INTERVAL '1 hour'`,
		reporterID,
	).Scan(&minCount, &hrCount, &newestAt, &oldestHr)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	if settings.RateLimitReportsMin > 0 && minCount >= settings.RateLimitReportsMin && newestAt != nil {
		wait := int(math.Max(1, math.Ceil(60-now.Sub(*newestAt).Seconds())))
		return nil, &RateLimitError{
			Message:    fmt.Sprintf("Too many reports. Try again in %ds.", wait),
			RetryAfter: wait,
		}
	}
	if settings.RateLimitReportsHour > 0 && hrCount >= settings.RateLimitReportsHour && oldestHr != nil {
		wait := int(math.Max(1, math.Ceil(3600-now.Sub(*oldestHr).Seconds())))
		return nil, &RateLimitError{
			Message:    fmt.Sprintf("Hourly report limit reached. Try again in %ds.", wait),
			RetryAfter: wait,
		}
	}

	var r Report
	err = pool.QueryRow(
		ctx,
		`INSERT INTO reports (comment_id, reporter_id, reason, notes)
		 VALUES ($1, $2, $3, NULLIF($4, ''))
		 RETURNING id, comment_id, reporter_id, reason, notes, status, created_at`,
		commentID, reporterID, reason, strings.TrimSpace(notes),
	).Scan(&r.ID, &r.CommentID, &r.ReporterID, &r.Reason, &r.Notes, &r.Status, &r.CreatedAt)
	if err != nil {
		if IsUniqueViolation(err) {
			return nil, ErrAlreadyReported
		}
		return nil, err
	}
	return &r, nil
}

func GetReportsQueue(ctx context.Context, pool *pgxpool.Pool, statusFilter string, page, limit int) ([]ReportQueueItem, int, error) {
	return GetReportsQueueScoped(ctx, pool, statusFilter, nil, page, limit)
}

func GetReportsQueueScoped(ctx context.Context, pool *pgxpool.Pool, statusFilter string, clientID *int64, page, limit int) ([]ReportQueueItem, int, error) {
	if statusFilter == "" {
		statusFilter = "pending"
	}
	var cid int64
	if clientID != nil {
		cid = *clientID
	}
	var total int
	if err := pool.QueryRow(
		ctx,
		`SELECT COUNT(*)
		 FROM reports r
		 JOIN comments c ON c.id = r.comment_id
		 WHERE r.status = $1
		   AND ($2 = 0 OR c.client_id = $2)`,
		statusFilter, cid,
	).Scan(&total); err != nil {
		return nil, 0, err
	}

	offset := (page - 1) * limit
	rows, err := pool.Query(
		ctx,
		`SELECT r.id, r.comment_id, r.reporter_id, rep.username, rep.avatar_url,
		        r.reason, r.notes, r.status, r.reviewed_by, r.reviewed_at, r.review_notes, r.created_at,
		        c.content, c.deleted_at IS NOT NULL, c.media_id,
		        c.user_id, auth.username, auth.avatar_url
		 FROM reports r
		 JOIN users rep ON rep.id = r.reporter_id
		 JOIN comments c ON c.id = r.comment_id
		 JOIN users auth ON auth.id = c.user_id
		 WHERE r.status = $1
		   AND ($2 = 0 OR c.client_id = $2)
		 ORDER BY r.created_at DESC
		 LIMIT $3 OFFSET $4`,
		statusFilter, cid, limit, offset,
	)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	items := make([]ReportQueueItem, 0)
	for rows.Next() {
		var item ReportQueueItem
		if err := rows.Scan(
			&item.ID, &item.CommentID, &item.ReporterID, &item.ReporterUsername, &item.ReporterAvatar,
			&item.Reason, &item.Notes, &item.Status, &item.ReviewedBy, &item.ReviewedAt, &item.ReviewNotes, &item.CreatedAt,
			&item.CommentContent, &item.CommentDeleted, &item.MediaID,
			&item.AuthorID, &item.AuthorUsername, &item.AuthorAvatarURL,
		); err != nil {
			return nil, 0, err
		}
		if item.CommentDeleted {
			item.CommentContent = "[deleted]"
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	mediaIDs := make([]int64, 0, len(items))
	for _, it := range items {
		mediaIDs = append(mediaIDs, it.MediaID)
	}
	byMedia, err := LoadMediaExternalIDs(ctx, pool, mediaIDs)
	if err != nil {
		return nil, 0, err
	}
	for i := range items {
		if m := byMedia[items[i].MediaID]; len(m) > 0 {
			items[i].MediaIDs = m
		}
	}
	return items, total, nil
}

func ResolveReport(ctx context.Context, pool *pgxpool.Pool, reportID int64, actorID int64, resolution, reviewNotes string, deleteComment bool) (*Report, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var commentID int64
	var status string
	err = tx.QueryRow(ctx, `SELECT comment_id, status FROM reports WHERE id = $1 FOR UPDATE`, reportID).Scan(&commentID, &status)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrReportNotFound
		}
		return nil, err
	}
	if status != "pending" {
		return nil, ErrInvalidReportState
	}

	notes := strings.TrimSpace(reviewNotes)
	var updated Report
	err = tx.QueryRow(
		ctx,
		`UPDATE reports
		 SET status = $2, reviewed_by = $3, reviewed_at = NOW(), review_notes = NULLIF($4, '')
		 WHERE id = $1
		 RETURNING id, comment_id, reporter_id, reason, notes, status, reviewed_by, reviewed_at, review_notes, created_at`,
		reportID, resolution, actorID, notes,
	).Scan(
		&updated.ID, &updated.CommentID, &updated.ReporterID, &updated.Reason,
		&updated.Notes, &updated.Status, &updated.ReviewedBy, &updated.ReviewedAt,
		&updated.ReviewNotes, &updated.CreatedAt,
	)
	if err != nil {
		return nil, err
	}

	if deleteComment {
		if _, err := tx.Exec(
			ctx,
			`UPDATE comments
			 SET deleted_at = COALESCE(deleted_at, NOW()),
			     deleted_by = COALESCE(deleted_by, $2),
			     moderation_action = 'mod_delete',
			     moderation_reason = COALESCE(NULLIF($3, ''), 'Deleted via report resolution'),
			     moderated_at = NOW(),
			     moderated_by = $2
			 WHERE id = $1`,
			commentID, actorID, notes,
		); err != nil {
			return nil, err
		}

		// Resolve all remaining pending reports on the deleted comment.
		if _, err := tx.Exec(
			ctx,
			`UPDATE reports
			 SET status = $2,
			     reviewed_by = $3,
			     reviewed_at = NOW(),
			     review_notes = COALESCE(NULLIF($4, ''), 'Resolved upon comment deletion')
			 WHERE comment_id = $1 AND status = 'pending' AND id <> $5`,
			commentID, resolution, actorID, notes, reportID,
		); err != nil {
			return nil, err
		}
	}

	if _, err := tx.Exec(
		ctx,
		`INSERT INTO moderation_logs (actor_id, comment_id, action, reason)
		 VALUES ($1, $2, $3, NULLIF($4, ''))`,
		actorID, commentID, "resolve_report_"+resolution, notes,
	); err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return &updated, nil
}
