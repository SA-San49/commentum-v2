package db

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"commentum/internal/badges"
	"commentum/internal/translate"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrCommentNotFound = errors.New("comment not found")
	ErrCommentDeleted  = errors.New("comment is deleted")
	ErrThreadLocked    = errors.New("comment thread is locked")
	ErrParentNotFound  = errors.New("parent comment not found")
	ErrMaxDepth        = errors.New("maximum nesting level exceeded")
	ErrForbidden       = errors.New("insufficient permissions")
)

type RateLimitError struct {
	Message    string
	RetryAfter int
}

func (e *RateLimitError) Error() string { return e.Message }

type CommentAuthor struct {
	ID             int64                     `json:"id"`
	Username       string                    `json:"username"`
	AvatarURL      *string                   `json:"avatar_url,omitempty"`
	BannerURL      *string                   `json:"banner_url,omitempty"`
	Role           string                    `json:"-"`
	RoleFlags
	Customizations Customizations            `json:"customizations"`
	Badges         []badges.Badge            `json:"badges,omitempty"`
	LinkedAccounts map[string]LinkedProvider `json:"linked_accounts,omitempty"`
}

type Comment struct {
	ID                int64             `json:"id"`
	MediaID           int64             `json:"-"`
	ClientID          int64             `json:"-"`
	SourceProvider    string            `json:"tracker"`
	MediaIDs          map[string]string `json:"media_ids,omitempty"`
	ParentID          *int64            `json:"parent_id,omitempty"`
	Depth             int               `json:"depth"`
	Content           string            `json:"content"`
	Tag               *int              `json:"tag,omitempty"`
	Labels            []string          `json:"labels"`
	Pinned            BoolFlag          `json:"pinned"`
	PinnedAt          *time.Time        `json:"pinned_at,omitempty"`
	Locked            BoolFlag          `json:"locked"`
	LockedAt          *time.Time        `json:"locked_at,omitempty"`
	Edited            BoolFlag          `json:"edited"`
	EditedAt          *time.Time        `json:"edited_at,omitempty"`
	EditCount         int               `json:"edit_count"`
	Deleted           BoolFlag          `json:"deleted"`
	DeletedAt         *time.Time     `json:"deleted_at,omitempty"`
	ModerationAction  *string        `json:"moderation_action,omitempty"`
	Upvotes           int            `json:"upvotes"`
	Downvotes         int            `json:"downvotes"`
	VoteScore         int            `json:"vote_score"`
	MyVote            *int           `json:"my_vote,omitempty"`
	OriginalLanguage  *string        `json:"original_language,omitempty"`
	LanguageName      *string        `json:"language_name,omitempty"`
	TranslatedContent *string        `json:"translated_content,omitempty"`
	TranslatedAt      *time.Time     `json:"translated_at,omitempty"`
	Author            *CommentAuthor `json:"author,omitempty"`
	CreatedAt         time.Time      `json:"created_at"`
	UpdatedAt         time.Time      `json:"updated_at"`
	ReplyCount        int            `json:"reply_count"`
	Replies           []*Comment     `json:"replies,omitempty"`

	// Internal field
	userID int64
}

func (c *Comment) AuthorUserID() int64 {
	return c.userID
}

func FindRecentCommenterIDs(ctx context.Context, pool *pgxpool.Pool, mediaID, excludeUserID int64, limit int) ([]int64, error) {
	rows, err := pool.Query(
		ctx,
		`SELECT DISTINCT user_id
		 FROM (
			SELECT user_id, created_at
			FROM comments
			WHERE media_id = $1 AND user_id <> $2 AND deleted_at IS NULL
			ORDER BY created_at DESC
			LIMIT 50
		 ) sub
		 LIMIT $3`,
		mediaID, excludeUserID, limit,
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

func FindUserIDsByUsernames(ctx context.Context, pool *pgxpool.Pool, lowerUsernames []string, excludeUserID int64) ([]int64, error) {
	if len(lowerUsernames) == 0 {
		return nil, nil
	}
	rows, err := pool.Query(
		ctx,
		`SELECT id FROM users WHERE lower(username) = ANY($1) AND id <> $2 LIMIT 20`,
		lowerUsernames, excludeUserID,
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

type CommentEdit struct {
	ID         int64     `json:"id"`
	CommentID  int64     `json:"comment_id"`
	EditedBy   int64     `json:"edited_by"`
	OldContent string    `json:"old_content"`
	NewContent string    `json:"new_content"`
	OldTag     *int      `json:"old_tag,omitempty"`
	NewTag     *int      `json:"new_tag,omitempty"`
	OldLabels  []string  `json:"old_labels"`
	NewLabels  []string  `json:"new_labels"`
	CreatedAt  time.Time `json:"created_at"`
}

type CreateCommentParams struct {
	User           *UserProfile
	ClientID       int64
	Provider       string
	ExternalID     string
	Scope          string
	ParentID       *int64
	Content        string
	Tag            *int
	Labels         []string
	Settings       RuntimeSettings
}

func IsStaffRole(role string) bool {
	switch role {
	case "moderator", "admin", "super_admin", "owner":
		return true
	default:
		return false
	}
}

func CreateComment(ctx context.Context, pool *pgxpool.Pool, p CreateCommentParams) (*Comment, error) {
	mediaID, err := ResolveOrCreateMedia(ctx, pool, p.Provider, p.ExternalID, p.Scope)
	if err != nil {
		return nil, err
	}

	depth := 0
	if p.ParentID != nil {
		var parentMediaID int64
		var parentDepth int
		var anyLocked bool
		err := pool.QueryRow(
			ctx,
			`WITH RECURSIVE chain AS (
				SELECT id, media_id, parent_id, depth, locked
				FROM comments
				WHERE id = $1
				UNION ALL
				SELECT c.id, c.media_id, c.parent_id, c.depth, c.locked
				FROM comments c
				JOIN chain ch ON c.id = ch.parent_id
			)
			SELECT
				(SELECT media_id FROM chain WHERE id = $1),
				(SELECT depth FROM chain WHERE id = $1),
				BOOL_OR(locked)
			FROM chain`,
			*p.ParentID,
		).Scan(&parentMediaID, &parentDepth, &anyLocked)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, ErrParentNotFound
			}
			return nil, err
		}
		if parentMediaID == 0 {
			return nil, ErrParentNotFound
		}
		if parentMediaID != mediaID {
			return nil, ErrParentNotFound
		}
		if anyLocked {
			return nil, ErrThreadLocked
		}
		depth = parentDepth + 1
		if p.Settings.MaxNestingLevel > 0 && depth > p.Settings.MaxNestingLevel {
			return nil, ErrMaxDepth
		}
	}

	// Anti-spam enforcement for regular users (staff exempt)
	if p.User.Role == "user" {
		if err := checkCommentSpam(ctx, pool, p.User.ID, p.Content, p.Settings); err != nil {
			return nil, err
		}
	}

	labels := p.Labels
	if labels == nil {
		labels = []string{}
	}

	var id int64
	err = pool.QueryRow(
		ctx,
		`INSERT INTO comments (media_id, user_id, client_id, source_provider, parent_id, depth, content, tag, labels)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		 RETURNING id`,
		mediaID, p.User.ID, p.ClientID, p.Provider, p.ParentID, depth, p.Content, p.Tag, labels,
	).Scan(&id)
	if err != nil {
		return nil, err
	}

	return GetCommentByID(ctx, pool, id, &p.User.ID, p.Settings.DecorationsEnabled)
}

func checkCommentSpam(ctx context.Context, pool *pgxpool.Pool, userID int64, content string, s RuntimeSettings) error {
	limit := s.RateLimitCommentsHour
	if s.RateLimitCommentsMin > limit {
		limit = s.RateLimitCommentsMin
	}
	if limit < 1 {
		limit = 1
	}

	rows, err := pool.Query(
		ctx,
		`SELECT created_at, content FROM comments
		 WHERE user_id = $1 AND created_at >= NOW() - INTERVAL '1 hour'
		 ORDER BY created_at DESC
		 LIMIT $2`,
		userID, limit,
	)
	if err != nil {
		return err
	}
	defer rows.Close()

	type recentRow struct {
		createdAt time.Time
		content   string
	}
	var recent []recentRow
	for rows.Next() {
		var r recentRow
		if err := rows.Scan(&r.createdAt, &r.content); err != nil {
			return err
		}
		recent = append(recent, r)
	}
	if len(recent) == 0 {
		return nil
	}

	now := time.Now()
	if s.CommentCooldownSec > 0 {
		age := now.Sub(recent[0].createdAt).Seconds()
		if age < float64(s.CommentCooldownSec) {
			wait := int(math.Ceil(float64(s.CommentCooldownSec) - age))
			return &RateLimitError{
				Message:    fmt.Sprintf("You're commenting too fast. Try again in %ds.", wait),
				RetryAfter: wait,
			}
		}
	}

	normNew := normalizeCompare(content)
	for _, r := range recent {
		if now.Sub(r.createdAt) < 10*time.Minute && normalizeCompare(r.content) == normNew {
			wait := int(math.Max(1, math.Ceil(600-now.Sub(r.createdAt).Seconds())))
			return &RateLimitError{
				Message:    "You already posted this comment recently.",
				RetryAfter: wait,
			}
		}
	}

	if s.RateLimitCommentsMin > 0 && len(recent) >= s.RateLimitCommentsMin {
		nthAge := now.Sub(recent[s.RateLimitCommentsMin-1].createdAt).Seconds()
		if nthAge < 60 {
			wait := int(math.Max(1, math.Ceil(60-nthAge)))
			return &RateLimitError{
				Message:    fmt.Sprintf("Slow down - max %d comments per minute. Try again in %ds.", s.RateLimitCommentsMin, wait),
				RetryAfter: wait,
			}
		}
	}

	if s.RateLimitCommentsHour > 0 && len(recent) >= s.RateLimitCommentsHour {
		oldestAge := now.Sub(recent[len(recent)-1].createdAt).Seconds()
		wait := int(math.Max(1, math.Ceil(3600-oldestAge)))
		return &RateLimitError{
			Message:    fmt.Sprintf("Comment limit reached (%d per hour). Try again later.", s.RateLimitCommentsHour),
			RetryAfter: wait,
		}
	}

	return nil
}

func normalizeCompare(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(s), " "))
}

func UpdateCommentTranslation(ctx context.Context, pool *pgxpool.Pool, commentID int64, res translate.Result) error {
	if res.OriginalLanguage == "" {
		return nil
	}
	var translated *string
	var translatedAt *time.Time
	if res.TranslatedContent != "" {
		t := res.TranslatedContent
		now := time.Now()
		translated = &t
		translatedAt = &now
	}
	_, err := pool.Exec(
		ctx,
		`UPDATE comments
		 SET original_language = $2,
		     translated_content = $3,
		     translated_at = $4
		 WHERE id = $1`,
		commentID, res.OriginalLanguage, translated, translatedAt,
	)
	return err
}

type EditCommentParams struct {
	CommentID  int64
	UserID     int64
	Content    string
	Tag        *int
	TagSet     bool
	Labels     []string
	LabelsSet  bool
	Decorations bool
}

func EditComment(ctx context.Context, pool *pgxpool.Pool, p EditCommentParams) (*Comment, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var (
		authorID   int64
		oldContent string
		oldTag     *int
		oldLabels  []string
		deletedAt  *time.Time
		locked     bool
	)
	err = tx.QueryRow(
		ctx,
		`SELECT user_id, content, tag, labels, deleted_at, locked
		 FROM comments
		 WHERE id = $1
		 FOR UPDATE`,
		p.CommentID,
	).Scan(&authorID, &oldContent, &oldTag, &oldLabels, &deletedAt, &locked)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrCommentNotFound
		}
		return nil, err
	}
	if deletedAt != nil {
		return nil, ErrCommentDeleted
	}
	if locked {
		return nil, ErrThreadLocked
	}
	if authorID != p.UserID {
		return nil, ErrForbidden
	}

	newTag := oldTag
	if p.TagSet {
		newTag = p.Tag
	}
	newLabels := oldLabels
	if p.LabelsSet {
		newLabels = p.Labels
		if newLabels == nil {
			newLabels = []string{}
		}
	}

	_, err = tx.Exec(
		ctx,
		`INSERT INTO comment_edits (comment_id, edited_by, old_content, new_content, old_tag, new_tag, old_labels, new_labels)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
		p.CommentID, p.UserID, oldContent, p.Content, oldTag, newTag, oldLabels, newLabels,
	)
	if err != nil {
		return nil, err
	}

	_, err = tx.Exec(
		ctx,
		`UPDATE comments
		 SET content = $2,
		     tag = $3,
		     labels = $4,
		     edited_at = NOW(),
		     edit_count = edit_count + 1,
		     original_language = NULL,
		     translated_content = NULL,
		     translated_at = NULL
		 WHERE id = $1`,
		p.CommentID, p.Content, newTag, newLabels,
	)
	if err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	return GetCommentByID(ctx, pool, p.CommentID, &p.UserID, p.Decorations)
}

func GetCommentEdits(ctx context.Context, pool *pgxpool.Pool, commentID int64) ([]CommentEdit, error) {
	var deletedAt *time.Time
	err := pool.QueryRow(ctx, `SELECT deleted_at FROM comments WHERE id = $1`, commentID).Scan(&deletedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrCommentNotFound
		}
		return nil, err
	}
	if deletedAt != nil {
		return nil, ErrCommentDeleted
	}

	rows, err := pool.Query(
		ctx,
		`SELECT id, comment_id, edited_by, old_content, new_content, old_tag, new_tag, old_labels, new_labels, created_at
		 FROM comment_edits
		 WHERE comment_id = $1
		 ORDER BY created_at DESC`,
		commentID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	edits := make([]CommentEdit, 0)
	for rows.Next() {
		var e CommentEdit
		if err := rows.Scan(
			&e.ID, &e.CommentID, &e.EditedBy,
			&e.OldContent, &e.NewContent,
			&e.OldTag, &e.NewTag,
			&e.OldLabels, &e.NewLabels,
			&e.CreatedAt,
		); err != nil {
			return nil, err
		}
		edits = append(edits, e)
	}
	return edits, rows.Err()
}

func DeleteComment(ctx context.Context, pool *pgxpool.Pool, commentID int64, actor *UserProfile, reason string) (*Comment, error) {
	return DeleteCommentScoped(ctx, pool, commentID, actor, nil, reason)
}

func DeleteCommentScoped(ctx context.Context, pool *pgxpool.Pool, commentID int64, actor *UserProfile, scopedClientID *int64, reason string) (*Comment, error) {
	var authorID, commentClientID int64
	var deletedAt *time.Time
	err := pool.QueryRow(ctx, `SELECT user_id, client_id, deleted_at FROM comments WHERE id = $1`, commentID).Scan(&authorID, &commentClientID, &deletedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrCommentNotFound
		}
		return nil, err
	}
	if deletedAt != nil {
		return nil, ErrCommentDeleted
	}

	isOwner := authorID == actor.ID
	isScopedMod := scopedClientID != nil && *scopedClientID > 0 && commentClientID == *scopedClientID
	if !isOwner && !IsStaffRole(actor.Role) && !isScopedMod {
		return nil, ErrForbidden
	}

	if isOwner {
		_, err = pool.Exec(
			ctx,
			`UPDATE comments SET deleted_at = NOW(), deleted_by = $2 WHERE id = $1`,
			commentID, actor.ID,
		)
	} else {
		_, err = pool.Exec(
			ctx,
			`UPDATE comments
			 SET deleted_at = NOW(),
			     deleted_by = $2,
			     moderation_action = 'mod_delete',
			     moderation_reason = NULLIF($3, ''),
			     moderated_at = NOW(),
			     moderated_by = $2
			 WHERE id = $1`,
			commentID, actor.ID, strings.TrimSpace(reason),
		)
	}
	if err != nil {
		return nil, err
	}

	return GetCommentByID(ctx, pool, commentID, &actor.ID, true)
}

func GetCommentByID(ctx context.Context, pool *pgxpool.Pool, commentID int64, viewerID *int64, decorationsEnabled bool) (*Comment, error) {
	var uid int64
	if viewerID != nil {
		uid = *viewerID
	}

	row := pool.QueryRow(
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
		        cv.vote
		 FROM comments c
		 JOIN users u ON u.id = c.user_id
		 LEFT JOIN comment_votes cv ON cv.comment_id = c.id AND cv.user_id = $2
		 WHERE c.id = $1`,
		commentID, uid,
	)

	c, err := scanComment(row, viewerID != nil, decorationsEnabled)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrCommentNotFound
		}
		return nil, err
	}
	if err := attachLinkedAccounts(ctx, pool, []*Comment{c}); err != nil {
		return nil, err
	}
	if err := AttachCommentMediaIDs(ctx, pool, []*Comment{c}); err != nil {
		return nil, err
	}
	return c, nil
}

type MediaCommentsQuery struct {
	Provider           string
	ExternalID         string
	Scope              string
	Sort               string
	Page               int
	Limit              int
	Paginate           bool
	Merge              bool
	Tag                *int
	Label              string
	ViewerID           *int64
	DecorationsEnabled bool
}

type MediaCommentsResult struct {
	MediaID    *int64            `json:"-"`
	Tracker    string            `json:"-"`
	MediaIDs   map[string]string `json:"media_ids"`
	Merged     BoolFlag          `json:"merged"`
	Comments   []*Comment        `json:"comments"`
	TotalRoots int               `json:"total_roots"`
	TotalCount int               `json:"total_comments"`
	TotalUp    int               `json:"total_upvotes"`
	TotalDown  int               `json:"total_downvotes"`
}

func GetMediaComments(ctx context.Context, pool *pgxpool.Pool, q MediaCommentsQuery) (*MediaCommentsResult, error) {
	mediaID, err := FindMediaID(ctx, pool, q.Provider, q.ExternalID, q.Scope)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return &MediaCommentsResult{
				Tracker:  q.Provider,
				MediaIDs: map[string]string{q.Provider: q.ExternalID},
				Merged:   BoolFlag(q.Merge),
				Comments: []*Comment{},
			}, nil
		}
		return nil, err
	}

	var sourceFilter string
	if !q.Merge {
		sourceFilter = q.Provider
	}

	var totalCount, totalUp, totalDown, totalRoots int
	err = pool.QueryRow(
		ctx,
		`SELECT
			COUNT(*) FILTER (WHERE c.deleted_at IS NULL),
			COALESCE(SUM(c.upvotes) FILTER (WHERE c.deleted_at IS NULL), 0),
			COALESCE(SUM(c.downvotes) FILTER (WHERE c.deleted_at IS NULL), 0),
			COUNT(*) FILTER (
				WHERE c.parent_id IS NULL
				  AND (c.deleted_at IS NULL OR EXISTS(SELECT 1 FROM comments rc WHERE rc.parent_id = c.id AND rc.deleted_at IS NULL))
			)
		 FROM comments c
		 WHERE c.media_id = $1
		   AND ($2 = '' OR c.source_provider = $2)
		   AND ($3::int IS NULL OR c.tag = $3)
		   AND ($4 = '' OR $4 = ANY(c.labels))`,
		mediaID, sourceFilter, q.Tag, q.Label,
	).Scan(&totalCount, &totalUp, &totalDown, &totalRoots)
	if err != nil {
		return nil, err
	}

	orderCols := "pinned DESC, pinned_at DESC NULLS LAST, created_at DESC"
	switch q.Sort {
	case "oldest":
		orderCols = "pinned DESC, pinned_at DESC NULLS LAST, created_at ASC"
	case "highest_rated", "top":
		orderCols = "pinned DESC, pinned_at DESC NULLS LAST, vote_score DESC, upvotes DESC, created_at DESC"
	case "lowest_rated":
		orderCols = "pinned DESC, pinned_at DESC NULLS LAST, vote_score ASC, downvotes DESC, created_at DESC"
	case "controversial":
		orderCols = "pinned DESC, pinned_at DESC NULLS LAST, LEAST(upvotes, downvotes) DESC, created_at DESC"
	}

	var uid int64
	if q.ViewerID != nil {
		uid = *q.ViewerID
	}

	limitSQL := ""
	args := []any{mediaID, sourceFilter, q.Tag, q.Label, uid}
	if q.Paginate {
		offset := (q.Page - 1) * q.Limit
		limitSQL = "LIMIT $6 OFFSET $7"
		args = append(args, q.Limit, offset)
	}

	querySQL := fmt.Sprintf(`
		SELECT c.id, c.media_id, c.user_id, c.client_id, c.source_provider, c.parent_id, c.depth,
		       c.content, c.tag, c.labels, c.pinned, c.pinned_at, c.locked, c.locked_at,
		       c.edited_at, c.edit_count, c.deleted_at, c.moderation_action,
		       c.upvotes, c.downvotes, c.vote_score,
		       c.original_language, c.translated_content, c.translated_at,
		       c.created_at, c.updated_at,
		       u.username, u.avatar_url, u.banner_url, u.role,
		       u.avatar_decoration, u.banner_theme, u.nameplate_theme, u.profile_effect_url,
		       GREATEST(
		           (SELECT COUNT(*)::int FROM comments rc WHERE rc.parent_id = c.id AND rc.deleted_at IS NULL AND ($2 = '' OR rc.source_provider = $2)),
		           COALESCE((SELECT dm.dantotsu_reply_count FROM dantotsu_id_mappings dm WHERE dm.comment_id = c.id), 0)
		       ) AS reply_count,
		       cv.vote
		FROM comments c
		JOIN users u ON u.id = c.user_id
		LEFT JOIN comment_votes cv ON cv.comment_id = c.id AND cv.user_id = $5
		WHERE c.media_id = $1
		  AND c.parent_id IS NULL
		  AND ($2 = '' OR c.source_provider = $2)
		  AND ($3::int IS NULL OR c.tag = $3)
		  AND ($4 = '' OR $4 = ANY(c.labels))
		  AND (c.deleted_at IS NULL OR EXISTS(SELECT 1 FROM comments rc WHERE rc.parent_id = c.id AND rc.deleted_at IS NULL AND ($2 = '' OR rc.source_provider = $2)))
		ORDER BY %s
		%s
	`, prefixColumns("c", orderCols), limitSQL)

	rows, err := pool.Query(ctx, querySQL, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	roots := make([]*Comment, 0)
	for rows.Next() {
		c, err := scanComment(rows, q.ViewerID != nil, q.DecorationsEnabled)
		if err != nil {
			return nil, err
		}
		roots = append(roots, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	if err := attachLinkedAccounts(ctx, pool, roots); err != nil {
		return nil, err
	}
	mediaIDs, err := GetMediaExternalIDs(ctx, pool, mediaID)
	if err != nil {
		return nil, err
	}
	if len(mediaIDs) == 0 {
		mediaIDs = map[string]string{q.Provider: q.ExternalID}
	}

	return &MediaCommentsResult{
		MediaID:    &mediaID,
		Tracker:    q.Provider,
		MediaIDs:   mediaIDs,
		Merged:     BoolFlag(q.Merge),
		Comments:   roots,
		TotalRoots: totalRoots,
		TotalCount: totalCount,
		TotalUp:    totalUp,
		TotalDown:  totalDown,
	}, nil
}

func prefixColumns(alias, clause string) string {
	replacer := strings.NewReplacer(
		"pinned_at", alias+".pinned_at",
		"pinned ", alias+".pinned ",
		"created_at", alias+".created_at",
		"vote_score", alias+".vote_score",
		"upvotes", alias+".upvotes",
		"downvotes", alias+".downvotes",
	)
	return replacer.Replace(clause)
}

func scanComment(row pgx.Row, hasViewer bool, decorationsEnabled bool) (*Comment, error) {
	var (
		c      Comment
		author CommentAuthor
		myVote *int16
	)

	err := row.Scan(
		&c.ID, &c.MediaID, &c.userID, &c.ClientID, &c.SourceProvider, &c.ParentID, &c.Depth,
		&c.Content, &c.Tag, &c.Labels, &c.Pinned, &c.PinnedAt, &c.Locked, &c.LockedAt,
		&c.EditedAt, &c.EditCount, &c.DeletedAt, &c.ModerationAction,
		&c.Upvotes, &c.Downvotes, &c.VoteScore,
		&c.OriginalLanguage, &c.TranslatedContent, &c.TranslatedAt,
		&c.CreatedAt, &c.UpdatedAt,
		&author.Username, &author.AvatarURL, &author.BannerURL, &author.Role,
		&author.Customizations.AvatarDecoration, &author.Customizations.BannerTheme,
		&author.Customizations.NameplateTheme, &author.Customizations.ProfileEffectURL,
		&c.ReplyCount, &myVote,
	)
	if err != nil {
		return nil, err
	}

	c.Edited = BoolFlag(c.EditedAt != nil)
	c.Deleted = BoolFlag(c.DeletedAt != nil)
	if c.OriginalLanguage != nil && *c.OriginalLanguage != "" {
		ln := translate.LanguageName(*c.OriginalLanguage)
		c.LanguageName = &ln
	}
	if hasViewer && myVote != nil {
		v := int(*myVote)
		c.MyVote = &v
	}

	if c.Deleted {
		c.Content = "[deleted]"
		c.Tag = nil
		c.Labels = []string{}
		c.OriginalLanguage = nil
		c.LanguageName = nil
		c.TranslatedContent = nil
		c.TranslatedAt = nil
		c.Author = nil
	} else {
		author.ID = c.userID
		author.RoleFlags = ResolveRoleFlags(author.Role)
		if !decorationsEnabled {
			author.Customizations.AvatarDecoration = nil
		}
		c.Author = &author
	}

	return &c, nil
}

// AttachCommentMediaIDs batch-populates external tracker IDs (e.g. {"anilist":"21"}) on comments.
func AttachCommentMediaIDs(ctx context.Context, pool *pgxpool.Pool, comments []*Comment) error {
	if len(comments) == 0 {
		return nil
	}
	ids := make([]int64, 0, len(comments))
	for _, c := range comments {
		if c != nil && c.MediaID > 0 {
			ids = append(ids, c.MediaID)
		}
	}
	byMedia, err := LoadMediaExternalIDs(ctx, pool, ids)
	if err != nil {
		return err
	}
	for _, c := range comments {
		if c != nil && len(byMedia[c.MediaID]) > 0 {
			c.MediaIDs = byMedia[c.MediaID]
		}
	}
	return nil
}

func attachLinkedAccounts(ctx context.Context, pool *pgxpool.Pool, comments []*Comment) error {
	idSet := make(map[int64]struct{})
	for _, c := range comments {
		if !c.Deleted && c.Author != nil {
			idSet[c.userID] = struct{}{}
		}
	}
	if len(idSet) == 0 {
		return nil
	}

	ids := make([]int64, 0, len(idSet))
	for id := range idSet {
		ids = append(ids, id)
	}

	rows, err := pool.Query(
		ctx,
		`SELECT user_id, provider, provider_user_id, provider_username, provider_avatar_url, provider_banner_url, is_primary, linked_at
		 FROM user_providers
		 WHERE user_id = ANY($1)
		 ORDER BY is_primary DESC, provider ASC`,
		ids,
	)
	if err != nil {
		return err
	}
	defer rows.Close()

	byUser := make(map[int64]map[string]LinkedProvider, len(ids))
	for rows.Next() {
		var uid int64
		var lp LinkedProvider
		if err := rows.Scan(
			&uid, &lp.Provider, &lp.ProviderUserID, &lp.Username,
			&lp.AvatarURL, &lp.BannerURL, &lp.IsPrimary, &lp.LinkedAt,
		); err != nil {
			return err
		}
		if byUser[uid] == nil {
			byUser[uid] = make(map[string]LinkedProvider)
		}
		byUser[uid][lp.Provider] = lp
	}
	if err := rows.Err(); err != nil {
		return err
	}

	type userPts struct {
		tier  string
		total int64
	}
	ptsByUser := make(map[int64]userPts, len(ids))
	ptsRows, err := pool.Query(
		ctx,
		`SELECT user_id, tier, total_points
		 FROM user_points
		 WHERE user_id = ANY($1)`,
		ids,
	)
	if err == nil {
		defer ptsRows.Close()
		for ptsRows.Next() {
			var uid int64
			var up userPts
			if scanErr := ptsRows.Scan(&uid, &up.tier, &up.total); scanErr == nil {
				ptsByUser[uid] = up
			}
		}
	}

	for _, c := range comments {
		if !c.Deleted && c.Author != nil {
			c.Author.LinkedAccounts = byUser[c.userID]
			up := ptsByUser[c.userID]
			c.Author.Badges = badges.Resolve(c.Author.Role, up.tier, up.total)
		}
	}
	return nil
}

type CommentRepliesResult struct {
	ParentID     int64      `json:"parent_id"`
	Replies      []*Comment `json:"replies"`
	TotalReplies int        `json:"total_replies"`
}

// GetCommentReplies loads paginated direct replies for a parent comment.
// Each reply includes its own reply_count so deeper threads can be expanded lazily.
func GetCommentReplies(ctx context.Context, pool *pgxpool.Pool, parentID int64, viewerID *int64, decorationsEnabled bool, sort string, page, limit int) (*CommentRepliesResult, error) {
	var exists bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM comments WHERE id = $1)`, parentID).Scan(&exists); err != nil {
		return nil, err
	}
	if !exists {
		return nil, ErrCommentNotFound
	}

	var totalReplies int
	if err := pool.QueryRow(
		ctx,
		`SELECT GREATEST(
			COUNT(*) FILTER (WHERE deleted_at IS NULL OR EXISTS(SELECT 1 FROM comments rc WHERE rc.parent_id = comments.id AND rc.deleted_at IS NULL)),
			COALESCE((SELECT dantotsu_reply_count FROM dantotsu_id_mappings WHERE comment_id = $1), 0)
		)::int
		FROM comments
		WHERE parent_id = $1`,
		parentID,
	).Scan(&totalReplies); err != nil {
		return nil, err
	}

	orderCols := "c.created_at ASC"
	switch sort {
	case "newest":
		orderCols = "c.created_at DESC"
	case "highest_rated", "top":
		orderCols = "c.vote_score DESC, c.upvotes DESC, c.created_at ASC"
	case "lowest_rated":
		orderCols = "c.vote_score ASC, c.downvotes DESC, c.created_at ASC"
	case "controversial":
		orderCols = "LEAST(c.upvotes, c.downvotes) DESC, c.created_at ASC"
	}

	var uid int64
	if viewerID != nil {
		uid = *viewerID
	}
	offset := (page - 1) * limit

	querySQL := fmt.Sprintf(`
		SELECT c.id, c.media_id, c.user_id, c.client_id, c.source_provider, c.parent_id, c.depth,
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
		       cv.vote
		FROM comments c
		JOIN users u ON u.id = c.user_id
		LEFT JOIN comment_votes cv ON cv.comment_id = c.id AND cv.user_id = $4
		WHERE c.parent_id = $1
		  AND (c.deleted_at IS NULL OR EXISTS(SELECT 1 FROM comments rc WHERE rc.parent_id = c.id AND rc.deleted_at IS NULL))
		ORDER BY %s
		LIMIT $2 OFFSET $3
	`, orderCols)

	rows, err := pool.Query(ctx, querySQL, parentID, limit, offset, uid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	replies := make([]*Comment, 0)
	for rows.Next() {
		c, err := scanComment(rows, viewerID != nil, decorationsEnabled)
		if err != nil {
			return nil, err
		}
		replies = append(replies, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	if err := attachLinkedAccounts(ctx, pool, replies); err != nil {
		return nil, err
	}
	if err := AttachCommentMediaIDs(ctx, pool, replies); err != nil {
		return nil, err
	}

	return &CommentRepliesResult{
		ParentID:     parentID,
		Replies:      replies,
		TotalReplies: totalReplies,
	}, nil
}

// ListCommentsModeration lists and searches comments across all media for moderator/admin/owner dashboards.
func ListCommentsModeration(ctx context.Context, pool *pgxpool.Pool, tracker, search string, userID *int64, deletedOnly *bool, page, limit int) ([]*Comment, int, error) {
	var uid int64
	if userID != nil {
		uid = *userID
	}
	var total int
	if err := pool.QueryRow(
		ctx,
		`SELECT COUNT(*)
		 FROM comments c
		 WHERE ($1 = '' OR c.source_provider = $1)
		   AND ($2 = 0 OR c.user_id = $2)
		   AND ($3::bool IS NULL OR ($3 = TRUE AND c.deleted_at IS NOT NULL) OR ($3 = FALSE AND c.deleted_at IS NULL))
		   AND ($4 = '' OR lower(c.content) LIKE '%' || lower($4) || '%')`,
		tracker, uid, deletedOnly, search,
	).Scan(&total); err != nil {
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
		 WHERE ($1 = '' OR c.source_provider = $1)
		   AND ($2 = 0 OR c.user_id = $2)
		   AND ($3::bool IS NULL OR ($3 = TRUE AND c.deleted_at IS NOT NULL) OR ($3 = FALSE AND c.deleted_at IS NULL))
		   AND ($4 = '' OR lower(c.content) LIKE '%' || lower($4) || '%')
		 ORDER BY c.created_at DESC
		 LIMIT $5 OFFSET $6`,
		tracker, uid, deletedOnly, search, limit, offset,
	)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	out := make([]*Comment, 0)
	for rows.Next() {
		c, err := scanComment(rows, false, true)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	if err := attachLinkedAccounts(ctx, pool, out); err != nil {
		return nil, 0, err
	}
	if err := AttachCommentMediaIDs(ctx, pool, out); err != nil {
		return nil, 0, err
	}
	return out, total, nil
}
