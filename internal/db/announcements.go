package db

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrAnnouncementNotFound = errors.New("announcement not found")
)

type Announcement struct {
	ID               int64      `json:"id"`
	ClientID         *int64     `json:"-"`
	AuthorID         *int64     `json:"author_id,omitempty"`
	AuthorName       *string    `json:"author_username,omitempty"`
	AuthorAvatar     *string    `json:"author_avatar_url,omitempty"`
	Title            string     `json:"title"`
	ShortDescription string     `json:"short_description"`
	FullContent      string     `json:"full_content,omitempty"`
	Category         string     `json:"category"`
	Priority         int        `json:"priority"`
	TargetRoles      []string   `json:"target_roles"`
	Status           string     `json:"status"`
	Pinned           BoolFlag   `json:"pinned"`
	Featured         BoolFlag   `json:"featured"`
	PublishedAt      *time.Time `json:"published_at,omitempty"`
	ExpiresAt        *time.Time `json:"expires_at,omitempty"`
	ViewCount        int        `json:"view_count"`
	IsRead           *BoolFlag  `json:"is_read,omitempty"`
	CreatedAt        time.Time  `json:"created_at"`
	UpdatedAt        time.Time  `json:"updated_at"`
}

func ListAnnouncements(ctx context.Context, pool *pgxpool.Pool, clientID int64, status, category string, viewerID *int64, includeRead bool, page, limit int) ([]Announcement, int, int, error) {
	var total int
	err := pool.QueryRow(
		ctx,
		`SELECT COUNT(*) FROM announcements a
		 WHERE (a.client_id IS NULL OR a.client_id = $1)
		   AND ($2 = 'all' OR a.status = $2)
		   AND ($2 = 'all' OR a.expires_at IS NULL OR a.expires_at > NOW())
		   AND ($3 = '' OR a.category = $3)`,
		clientID, status, category,
	).Scan(&total)
	if err != nil {
		return nil, 0, 0, err
	}

	var uid int64
	if viewerID != nil {
		uid = *viewerID
	}

	offset := (page - 1) * limit
	rows, err := pool.Query(
		ctx,
		`SELECT a.id, a.client_id, a.author_id, u.username, u.avatar_url,
		        a.title, a.short_description, a.category, a.priority, a.target_roles,
		        a.status, a.pinned, a.featured, a.published_at, a.expires_at, a.view_count,
		        a.created_at, a.updated_at,
		        (ar.user_id IS NOT NULL)
		 FROM announcements a
		 LEFT JOIN users u ON u.id = a.author_id
		 LEFT JOIN announcement_reads ar ON ar.announcement_id = a.id AND ar.user_id = $4
		 WHERE (a.client_id IS NULL OR a.client_id = $1)
		   AND ($2 = 'all' OR a.status = $2)
		   AND ($2 = 'all' OR a.expires_at IS NULL OR a.expires_at > NOW())
		   AND ($3 = '' OR a.category = $3)
		   AND ($4 = 0 OR $5 = TRUE OR ar.user_id IS NULL)
		 ORDER BY a.pinned DESC, a.priority DESC, a.published_at DESC NULLS LAST, a.created_at DESC
		 LIMIT $6 OFFSET $7`,
		clientID, status, category, uid, includeRead, limit, offset,
	)
	if err != nil {
		return nil, 0, 0, err
	}
	defer rows.Close()

	items := make([]Announcement, 0)
	for rows.Next() {
		var a Announcement
		var read bool
		if err := rows.Scan(
			&a.ID, &a.ClientID, &a.AuthorID, &a.AuthorName, &a.AuthorAvatar,
			&a.Title, &a.ShortDescription, &a.Category, &a.Priority, &a.TargetRoles,
			&a.Status, &a.Pinned, &a.Featured, &a.PublishedAt, &a.ExpiresAt, &a.ViewCount,
			&a.CreatedAt, &a.UpdatedAt, &read,
		); err != nil {
			return nil, 0, 0, err
		}
		if viewerID != nil {
			r := BoolFlag(read)
			a.IsRead = &r
		}
		items = append(items, a)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, 0, err
	}

	unread := 0
	if viewerID != nil {
		unread, err = GetAnnouncementUnreadCount(ctx, pool, clientID, *viewerID)
		if err != nil {
			return nil, 0, 0, err
		}
	}

	return items, total, unread, nil
}

func GetAnnouncementUnreadCount(ctx context.Context, pool *pgxpool.Pool, clientID, userID int64) (int, error) {
	var unread int
	err := pool.QueryRow(
		ctx,
		`SELECT COUNT(*) FROM announcements a
		 WHERE (a.client_id IS NULL OR a.client_id = $1)
		   AND a.status = 'published'
		   AND (a.expires_at IS NULL OR a.expires_at > NOW())
		   AND NOT EXISTS (
		       SELECT 1 FROM announcement_reads ar
		       WHERE ar.announcement_id = a.id AND ar.user_id = $2
		   )`,
		clientID, userID,
	).Scan(&unread)
	return unread, err
}

func GetAnnouncementByID(ctx context.Context, pool *pgxpool.Pool, id int64, viewerID *int64, incrementView bool) (*Announcement, error) {
	var uid int64
	if viewerID != nil {
		uid = *viewerID
	}

	if incrementView {
		_, _ = pool.Exec(ctx, `UPDATE announcements SET view_count = view_count + 1 WHERE id = $1`, id)
	}

	var a Announcement
	var read bool
	err := pool.QueryRow(
		ctx,
		`SELECT a.id, a.client_id, a.author_id, u.username, u.avatar_url,
		        a.title, a.short_description, a.full_content, a.category, a.priority, a.target_roles,
		        a.status, a.pinned, a.featured, a.published_at, a.expires_at, a.view_count,
		        a.created_at, a.updated_at,
		        (ar.user_id IS NOT NULL)
		 FROM announcements a
		 LEFT JOIN users u ON u.id = a.author_id
		 LEFT JOIN announcement_reads ar ON ar.announcement_id = a.id AND ar.user_id = $2
		 WHERE a.id = $1`,
		id, uid,
	).Scan(
		&a.ID, &a.ClientID, &a.AuthorID, &a.AuthorName, &a.AuthorAvatar,
		&a.Title, &a.ShortDescription, &a.FullContent, &a.Category, &a.Priority, &a.TargetRoles,
		&a.Status, &a.Pinned, &a.Featured, &a.PublishedAt, &a.ExpiresAt, &a.ViewCount,
		&a.CreatedAt, &a.UpdatedAt, &read,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrAnnouncementNotFound
		}
		return nil, err
	}
	if viewerID != nil {
		r := BoolFlag(read)
		a.IsRead = &r
	}
	return &a, nil
}

func RecordAnnouncementView(ctx context.Context, pool *pgxpool.Pool, annID int64, userID *int64, clientID int64) error {
	var exists bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM announcements WHERE id = $1)`, annID).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return ErrAnnouncementNotFound
	}
	_, err := pool.Exec(
		ctx,
		`INSERT INTO announcement_views (announcement_id, user_id, client_id) VALUES ($1, $2, NULLIF($3, 0))`,
		annID, userID, clientID,
	)
	return err
}

func MarkAnnouncementRead(ctx context.Context, pool *pgxpool.Pool, annID, userID int64) error {
	var exists bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM announcements WHERE id = $1)`, annID).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return ErrAnnouncementNotFound
	}
	_, err := pool.Exec(
		ctx,
		`INSERT INTO announcement_reads (announcement_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
		annID, userID,
	)
	return err
}

type CreateAnnouncementParams struct {
	ClientID         *int64
	AuthorID         int64
	Title            string
	ShortDescription string
	FullContent      string
	Category         string
	Priority         int
	TargetRoles      []string
	Pinned           BoolFlag
	Featured         BoolFlag
	Publish          bool
	ExpiresAt        *time.Time
}

func CreateAnnouncement(ctx context.Context, pool *pgxpool.Pool, p CreateAnnouncementParams) (*Announcement, error) {
	if p.Category == "" {
		p.Category = "general"
	}
	if p.TargetRoles == nil {
		p.TargetRoles = []string{}
	}
	status := "draft"
	var pubAt *time.Time
	if p.Publish {
		status = "published"
		now := time.Now()
		pubAt = &now
	}

	var id int64
	err := pool.QueryRow(
		ctx,
		`INSERT INTO announcements
		 (client_id, author_id, title, short_description, full_content, category, priority, target_roles, status, pinned, featured, published_at, expires_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
		 RETURNING id`,
		p.ClientID, p.AuthorID, p.Title, p.ShortDescription, p.FullContent,
		p.Category, p.Priority, p.TargetRoles, status, p.Pinned, p.Featured, pubAt, p.ExpiresAt,
	).Scan(&id)
	if err != nil {
		return nil, err
	}
	return GetAnnouncementByID(ctx, pool, id, &p.AuthorID, false)
}

type UpdateAnnouncementParams struct {
	Title            *string
	ShortDescription *string
	FullContent      *string
	Category         *string
	Priority         *int
	TargetRoles      []string
	Pinned           *BoolFlag
	Featured         *BoolFlag
	ExpiresAt        *time.Time
}

func UpdateAnnouncement(ctx context.Context, pool *pgxpool.Pool, id int64, p UpdateAnnouncementParams) (*Announcement, error) {
	_, err := pool.Exec(
		ctx,
		`UPDATE announcements
		 SET title             = COALESCE($2, title),
		     short_description = COALESCE($3, short_description),
		     full_content      = COALESCE($4, full_content),
		     category          = COALESCE($5, category),
		     priority          = COALESCE($6, priority),
		     target_roles      = COALESCE($7, target_roles),
		     pinned            = COALESCE($8, pinned),
		     featured          = COALESCE($9, featured),
		     expires_at        = COALESCE($10, expires_at)
		 WHERE id = $1`,
		id, p.Title, p.ShortDescription, p.FullContent, p.Category, p.Priority, p.TargetRoles, p.Pinned, p.Featured, p.ExpiresAt,
	)
	if err != nil {
		return nil, err
	}
	return GetAnnouncementByID(ctx, pool, id, nil, false)
}

func SetAnnouncementStatus(ctx context.Context, pool *pgxpool.Pool, id int64, status string) (*Announcement, error) {
	var tag int64
	if status == "published" {
		err := pool.QueryRow(
			ctx,
			`UPDATE announcements SET status = 'published', published_at = COALESCE(published_at, NOW()) WHERE id = $1 RETURNING id`,
			id,
		).Scan(&tag)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, ErrAnnouncementNotFound
			}
			return nil, err
		}
	} else {
		err := pool.QueryRow(
			ctx,
			`UPDATE announcements SET status = $2 WHERE id = $1 RETURNING id`,
			id, status,
		).Scan(&tag)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, ErrAnnouncementNotFound
			}
			return nil, err
		}
	}
	return GetAnnouncementByID(ctx, pool, id, nil, false)
}

func DeleteAnnouncement(ctx context.Context, pool *pgxpool.Pool, id int64) error {
	tag, err := pool.Exec(ctx, `DELETE FROM announcements WHERE id = $1`, id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrAnnouncementNotFound
	}
	_, _ = pool.Exec(
		ctx,
		`DELETE FROM notifications WHERE type = 'announcement_published' AND metadata->>'announcement_id' = $1::text`,
		id,
	)
	return nil
}

type AnnouncementAnalytics struct {
	AnnouncementID int64 `json:"announcement_id"`
	ViewCount      int   `json:"view_count"`
	LoggedViews    int   `json:"logged_views"`
	UniqueViewers  int   `json:"unique_viewers"`
	ReadCount      int   `json:"read_count"`
}

func GetAnnouncementAnalytics(ctx context.Context, pool *pgxpool.Pool, id int64) (*AnnouncementAnalytics, error) {
	var a AnnouncementAnalytics
	a.AnnouncementID = id
	err := pool.QueryRow(
		ctx,
		`SELECT
			a.view_count,
			(SELECT COUNT(*) FROM announcement_views v WHERE v.announcement_id = a.id),
			(SELECT COUNT(DISTINCT v.user_id) FROM announcement_views v WHERE v.announcement_id = a.id AND v.user_id IS NOT NULL),
			(SELECT COUNT(*) FROM announcement_reads r WHERE r.announcement_id = a.id)
		 FROM announcements a
		 WHERE a.id = $1`,
		id,
	).Scan(&a.ViewCount, &a.LoggedViews, &a.UniqueViewers, &a.ReadCount)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrAnnouncementNotFound
		}
		return nil, err
	}
	return &a, nil
}

func ListAnnouncementTargetUserIDs(ctx context.Context, pool *pgxpool.Pool, clientID *int64) ([]int64, error) {
	rows, err := pool.Query(
		ctx,
		`SELECT DISTINCT user_id FROM fcm_tokens
		 WHERE is_active = TRUE AND ($1::bigint IS NULL OR client_id = $1)`,
		clientID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}
