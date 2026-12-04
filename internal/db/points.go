package db

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	"commentum/internal/badges"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrDuplicateRewardClaim = errors.New("reward already claimed for this ref_id")
)

type PointsConfig struct {
	Enabled             BoolFlag `json:"enabled"`
	PerComment          int  `json:"per_comment"`
	PerReply            int  `json:"per_reply"`
	PerUpvoteReceived   int  `json:"per_upvote_received"`
	PerDownvoteReceived int  `json:"per_downvote_received"`
	PerVoteCast         int  `json:"per_vote_cast"`
	PerPinned           int  `json:"per_pinned"`
	Streak7DayBonus     int  `json:"streak_7_day_bonus"`
	Streak30DayBonus    int  `json:"streak_30_day_bonus"`
	PenaltyWarning      int  `json:"penalty_warning"`
	PenaltyModDelete    int  `json:"penalty_mod_delete"`
	PenaltyBan          int  `json:"penalty_ban"`
	PerAd               int  `json:"per_ad"`
}

type PointsBreakdown struct {
	FromComments         int64  `json:"from_comments"`
	FromReplies          int64  `json:"from_replies"`
	FromUpvotesReceived  int64  `json:"from_upvotes_received"`
	FromDownvotesApplied *int64 `json:"from_downvotes_received,omitempty"`
	FromVotesCast        int64  `json:"from_votes_cast"`
	FromPinned           int64  `json:"from_pinned"`
	FromStreak           int64  `json:"from_streak"`
	FromAds              int64  `json:"from_ads"`
	RoleBonus            int64  `json:"role_bonus"`
	Adjustments          int64  `json:"adjustments"`
	PointsSpent          int64  `json:"points_spent"`
	PenaltyWarnings      *int64 `json:"penalty_warnings,omitempty"`
	PenaltyModDeletes    *int64 `json:"penalty_mod_deletes,omitempty"`
	PenaltyBan           *int64 `json:"penalty_ban,omitempty"`
}

type BonusTag struct {
	Text  string `json:"text"`
	Color string `json:"color"`
	Label string `json:"label"`
}

type UserPointsSummary struct {
	UserID           int64           `json:"user_id"`
	Role             string          `json:"-"`
	RoleFlags
	Points           int64           `json:"points"`
	RealPoints       int64           `json:"real_points"`
	TotalPoints      int64           `json:"total_points"`
	DisplayPoints    string          `json:"display_points"`
	IsInfinite       BoolFlag        `json:"is_infinite"`
	Tier             string          `json:"tier"`
	NextTierAt       *int            `json:"next_tier_at,omitempty"`
	PointsToNextTier *int64          `json:"points_to_next_tier,omitempty"`
	Streak           int             `json:"streak"`
	LongestStreak    int             `json:"longest_streak"`
	Rank             *int            `json:"rank,omitempty"`
	BonusTag         *BonusTag       `json:"bonus_tag,omitempty"`
	Badges           []badges.Badge  `json:"badges"`
	Breakdown        PointsBreakdown `json:"breakdown"`
}

type LeaderboardEntry struct {
	Rank             int            `json:"rank"`
	UserID           int64          `json:"user_id"`
	Username         string         `json:"username"`
	AvatarURL        *string        `json:"avatar_url,omitempty"`
	BannerURL        *string        `json:"banner_url,omitempty"`
	Role             string         `json:"-"`
	RoleFlags
	Customizations   Customizations `json:"customizations"`
	RealPoints       int64          `json:"real_points"`
	TotalPoints      int64          `json:"total_points"`
	DisplayPoints    string         `json:"display_points"`
	IsInfinite       BoolFlag       `json:"is_infinite"`
	Tier             string         `json:"tier"`
	Streak           int            `json:"streak"`
	LongestStreak    int            `json:"longest_streak"`
	BonusTag         *BonusTag      `json:"bonus_tag,omitempty"`
	Badges           []badges.Badge `json:"badges"`
}

func LoadPointsConfig(ctx context.Context, pool *pgxpool.Pool) PointsConfig {
	cfg := PointsConfig{
		Enabled:             true,
		PerComment:          5,
		PerReply:            3,
		PerUpvoteReceived:   2,
		PerDownvoteReceived: 1,
		PerVoteCast:         1,
		PerPinned:           15,
		Streak7DayBonus:     10,
		Streak30DayBonus:    25,
		PenaltyWarning:      20,
		PenaltyModDelete:    10,
		PenaltyBan:          100,
		PerAd:               10,
	}

	rows, err := pool.Query(ctx, `SELECT key, value FROM system_settings WHERE key LIKE 'points_%'`)
	if err != nil {
		return cfg
	}
	defer rows.Close()

	for rows.Next() {
		var k string
		var raw []byte
		if err := rows.Scan(&k, &raw); err != nil {
			continue
		}
		switch k {
		case "points_enabled":
			_ = json.Unmarshal(raw, &cfg.Enabled)
		case "points_per_comment":
			_ = json.Unmarshal(raw, &cfg.PerComment)
		case "points_per_reply":
			_ = json.Unmarshal(raw, &cfg.PerReply)
		case "points_per_upvote_received":
			_ = json.Unmarshal(raw, &cfg.PerUpvoteReceived)
		case "points_per_downvote_received":
			_ = json.Unmarshal(raw, &cfg.PerDownvoteReceived)
		case "points_per_vote_cast":
			_ = json.Unmarshal(raw, &cfg.PerVoteCast)
		case "points_per_pinned":
			_ = json.Unmarshal(raw, &cfg.PerPinned)
		case "points_streak_7_day_bonus":
			_ = json.Unmarshal(raw, &cfg.Streak7DayBonus)
		case "points_streak_30_day_bonus":
			_ = json.Unmarshal(raw, &cfg.Streak30DayBonus)
		case "points_penalty_warning":
			_ = json.Unmarshal(raw, &cfg.PenaltyWarning)
		case "points_penalty_mod_delete":
			_ = json.Unmarshal(raw, &cfg.PenaltyModDelete)
		case "points_penalty_ban":
			_ = json.Unmarshal(raw, &cfg.PenaltyBan)
		case "points_per_ad":
			_ = json.Unmarshal(raw, &cfg.PerAd)
		}
	}
	return cfg
}

func roleBonusAmount(role string) int64 {
	switch role {
	case "super_admin":
		return 300
	case "admin":
		return 150
	case "moderator":
		return 50
	default:
		return 0
	}
}

func ResolveBonusTag(role string) *BonusTag {
	if role == "owner" || role == "app_owner" {
		label := "Commentum Owner"
		if role == "app_owner" {
			label = "App Creator"
		}
		return &BonusTag{Text: "∞", Color: "#FFD700", Label: label}
	}
	bonus := roleBonusAmount(role)
	if bonus <= 0 {
		return nil
	}
	color, label := "#5865F2", "Mod"
	if role == "super_admin" {
		color, label = "#ED4245", "SuperAdmin"
	} else if role == "admin" {
		color, label = "#E67E22", "Admin"
	}
	return &BonusTag{Text: "+" + strconv.FormatInt(bonus, 10), Color: color, Label: label}
}

func computeTier(points int64, isInfinite bool) (string, *int, *int64) {
	if isInfinite {
		return "elite", nil, nil
	}
	switch {
	case points >= 5000:
		return "elite", nil, nil
	case points >= 1500:
		next := 5000
		rem := int64(next) - points
		return "veteran", &next, &rem
	case points >= 500:
		next := 1500
		rem := int64(next) - points
		return "active", &next, &rem
	case points >= 100:
		next := 500
		rem := int64(next) - points
		return "regular", &next, &rem
	default:
		next := 100
		rem := int64(next) - points
		return "newcomer", &next, &rem
	}
}

type dbQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

func GetUserPoints(ctx context.Context, pool *pgxpool.Pool, userID int64, includePrivate bool) (*UserPointsSummary, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	summary, err := calculateUserPointsWithConfig(ctx, tx, LoadPointsConfig(ctx, pool), userID, includePrivate, true)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return summary, nil
}

func CalculateAndSaveUserPointsTx(ctx context.Context, tx pgx.Tx, userID int64) (*UserPointsSummary, error) {
	// Load config on separate pool? We can query system_settings inside tx safely.
	cfg := loadPointsConfigQuerier(ctx, tx)
	return calculateUserPointsWithConfig(ctx, tx, cfg, userID, true, true)
}

func loadPointsConfigQuerier(ctx context.Context, q dbQuerier) PointsConfig {
	cfg := PointsConfig{
		Enabled:             true,
		PerComment:          5,
		PerReply:            3,
		PerUpvoteReceived:   2,
		PerDownvoteReceived: 1,
		PerVoteCast:         1,
		PerPinned:           15,
		Streak7DayBonus:     10,
		Streak30DayBonus:    25,
		PenaltyWarning:      20,
		PenaltyModDelete:    10,
		PenaltyBan:          100,
		PerAd:               10,
	}
	rows, err := q.Query(ctx, `SELECT key, value FROM system_settings WHERE key LIKE 'points_%'`)
	if err != nil {
		return cfg
	}
	defer rows.Close()
	for rows.Next() {
		var k string
		var raw []byte
		if rows.Scan(&k, &raw) != nil {
			continue
		}
		switch k {
		case "points_enabled":
			_ = json.Unmarshal(raw, &cfg.Enabled)
		case "points_per_comment":
			_ = json.Unmarshal(raw, &cfg.PerComment)
		case "points_per_reply":
			_ = json.Unmarshal(raw, &cfg.PerReply)
		case "points_per_upvote_received":
			_ = json.Unmarshal(raw, &cfg.PerUpvoteReceived)
		case "points_per_downvote_received":
			_ = json.Unmarshal(raw, &cfg.PerDownvoteReceived)
		case "points_per_vote_cast":
			_ = json.Unmarshal(raw, &cfg.PerVoteCast)
		case "points_per_pinned":
			_ = json.Unmarshal(raw, &cfg.PerPinned)
		case "points_streak_7_day_bonus":
			_ = json.Unmarshal(raw, &cfg.Streak7DayBonus)
		case "points_streak_30_day_bonus":
			_ = json.Unmarshal(raw, &cfg.Streak30DayBonus)
		case "points_penalty_warning":
			_ = json.Unmarshal(raw, &cfg.PenaltyWarning)
		case "points_penalty_mod_delete":
			_ = json.Unmarshal(raw, &cfg.PenaltyModDelete)
		case "points_penalty_ban":
			_ = json.Unmarshal(raw, &cfg.PenaltyBan)
		case "points_per_ad":
			_ = json.Unmarshal(raw, &cfg.PerAd)
		}
	}
	return cfg
}

func calculateUserPointsWithConfig(ctx context.Context, tx pgx.Tx, cfg PointsConfig, userID int64, includePrivate bool, persist bool) (*UserPointsSummary, error) {
	var (
		role       string
		warnings   int
		bannedAt   *time.Time
		bannedUntil *time.Time
	)
	err := tx.QueryRow(
		ctx,
		`SELECT role, warnings_count, banned_at, banned_until FROM users WHERE id = $1`,
		userID,
	).Scan(&role, &warnings, &bannedAt, &bannedUntil)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUserNotFound
		}
		return nil, err
	}

	var topCount, replyCount, pinnedCount, modDeletedCount int64
	err = tx.QueryRow(
		ctx,
		`SELECT
			COUNT(*) FILTER (WHERE parent_id IS NULL AND deleted_at IS NULL),
			COUNT(*) FILTER (WHERE parent_id IS NOT NULL AND deleted_at IS NULL),
			COUNT(*) FILTER (WHERE pinned = TRUE AND deleted_at IS NULL),
			COUNT(*) FILTER (WHERE moderation_action = 'mod_delete')
		 FROM comments
		 WHERE user_id = $1`,
		userID,
	).Scan(&topCount, &replyCount, &pinnedCount, &modDeletedCount)
	if err != nil {
		return nil, err
	}

	var upvotesRecv, downvotesRecv int64
	err = tx.QueryRow(
		ctx,
		`SELECT
			COUNT(*) FILTER (WHERE cv.vote = 1),
			COUNT(*) FILTER (WHERE cv.vote = -1)
		 FROM comment_votes cv
		 JOIN comments c ON c.id = cv.comment_id
		 WHERE c.user_id = $1 AND cv.user_id <> $1`,
		userID,
	).Scan(&upvotesRecv, &downvotesRecv)
	if err != nil {
		return nil, err
	}

	var votesCast int64
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM comment_votes WHERE user_id = $1`, userID).Scan(&votesCast); err != nil {
		return nil, err
	}

	// Streak computation from active comment dates (UTC)
	dateRows, err := tx.Query(
		ctx,
		`SELECT DISTINCT (created_at AT TIME ZONE 'UTC')::date AS d
		 FROM comments
		 WHERE user_id = $1 AND deleted_at IS NULL
		 ORDER BY d DESC`,
		userID,
	)
	if err != nil {
		return nil, err
	}
	var dates []time.Time
	for dateRows.Next() {
		var d time.Time
		if err := dateRows.Scan(&d); err != nil {
			dateRows.Close()
			return nil, err
		}
		dates = append(dates, d)
	}
	dateRows.Close()

	curStreak, bestStreak := computeStreaks(dates, time.Now().UTC())

	var prevSpent, prevBonus int64
	var prevLongest int
	err = tx.QueryRow(
		ctx,
		`SELECT points_spent, points_bonus, longest_streak FROM user_points WHERE user_id = $1`,
		userID,
	).Scan(&prevSpent, &prevBonus, &prevLongest)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	if prevLongest > bestStreak {
		bestStreak = prevLongest
	}

	var adjustments int64
	if err := tx.QueryRow(
		ctx,
		`SELECT COALESCE(SUM(points), 0) FROM user_point_adjustments WHERE user_id = $1`,
		userID,
	).Scan(&adjustments); err != nil {
		return nil, err
	}

	fromComments := topCount * int64(cfg.PerComment)
	fromReplies := replyCount * int64(cfg.PerReply)
	fromUp := upvotesRecv * int64(cfg.PerUpvoteReceived)
	fromDown := downvotesRecv * int64(cfg.PerDownvoteReceived)
	fromVotesCast := votesCast * int64(cfg.PerVoteCast)
	fromPinned := pinnedCount * int64(cfg.PerPinned)

	var fromStreak int64
	if curStreak >= 30 {
		fromStreak = int64(cfg.Streak30DayBonus)
	} else if curStreak >= 7 {
		fromStreak = int64(cfg.Streak7DayBonus)
	}

	penWarn := int64(warnings) * int64(cfg.PenaltyWarning)
	penModDel := modDeletedCount * int64(cfg.PenaltyModDelete)
	var penBan int64
	if isActiveRestriction(bannedAt, bannedUntil, time.Now()) {
		penBan = int64(cfg.PenaltyBan)
	}

	activityNet := fromComments + fromReplies + fromUp + fromVotesCast + fromPinned + fromStreak - fromDown - penWarn - penModDel - penBan
	if activityNet < 0 {
		activityNet = 0
	}

	realPoints := activityNet + prevBonus - prevSpent + adjustments
	isInf := role == "owner" || role == "app_owner"
	roleBonus := roleBonusAmount(role)
	totalPoints := realPoints + roleBonus

	tier, nextAt, toNext := computeTier(totalPoints, isInf)
	display := strconv.FormatInt(totalPoints, 10)
	if isInf {
		display = "∞"
	}

	if persist {
		_, err = tx.Exec(
			ctx,
			`INSERT INTO user_points (user_id, real_points, total_points, points_spent, points_bonus, tier, streak_days, longest_streak)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
			 ON CONFLICT (user_id) DO UPDATE
			 SET real_points    = EXCLUDED.real_points,
			     total_points   = EXCLUDED.total_points,
			     tier           = EXCLUDED.tier,
			     streak_days    = EXCLUDED.streak_days,
			     longest_streak = GREATEST(user_points.longest_streak, EXCLUDED.longest_streak)`,
			userID, realPoints, totalPoints, prevSpent, prevBonus, tier, curStreak, bestStreak,
		)
		if err != nil {
			return nil, err
		}
	}

	var rank *int
	var r int
	if err := tx.QueryRow(
		ctx,
		`SELECT 1 + COUNT(*) FROM user_points WHERE real_points > $1`,
		realPoints,
	).Scan(&r); err == nil {
		rank = &r
	}

	bd := PointsBreakdown{
		FromComments:        fromComments,
		FromReplies:         fromReplies,
		FromUpvotesReceived: fromUp,
		FromVotesCast:       fromVotesCast,
		FromPinned:          fromPinned,
		FromStreak:          fromStreak,
		FromAds:             prevBonus,
		RoleBonus:           roleBonus,
		Adjustments:         adjustments,
		PointsSpent:         prevSpent,
	}
	if includePrivate {
		bd.FromDownvotesApplied = &fromDown
		bd.PenaltyWarnings = &penWarn
		bd.PenaltyModDeletes = &penModDel
		bd.PenaltyBan = &penBan
	}

	return &UserPointsSummary{
		UserID:           userID,
		Role:             role,
		RoleFlags:        ResolveRoleFlags(role),
		Points:           totalPoints,
		RealPoints:       realPoints,
		TotalPoints:      totalPoints,
		DisplayPoints:    display,
		IsInfinite:       BoolFlag(isInf),
		Tier:             tier,
		NextTierAt:       nextAt,
		PointsToNextTier: toNext,
		Streak:           curStreak,
		LongestStreak:    bestStreak,
		Rank:             rank,
		BonusTag:         ResolveBonusTag(role),
		Badges:           badges.Resolve(role, tier, totalPoints),
		Breakdown:        bd,
	}, nil
}

func computeStreaks(descDates []time.Time, nowUTC time.Time) (current int, longest int) {
	if len(descDates) == 0 {
		return 0, 0
	}
	today := time.Date(nowUTC.Year(), nowUTC.Month(), nowUTC.Day(), 0, 0, 0, 0, time.UTC)
	yesterday := today.AddDate(0, 0, -1)

	first := time.Date(descDates[0].Year(), descDates[0].Month(), descDates[0].Day(), 0, 0, 0, 0, time.UTC)
	activeFromToday := first.Equal(today) || first.Equal(yesterday)

	run := 1
	longest = 1
	for i := 1; i < len(descDates); i++ {
		prev := time.Date(descDates[i-1].Year(), descDates[i-1].Month(), descDates[i-1].Day(), 0, 0, 0, 0, time.UTC)
		cur := time.Date(descDates[i].Year(), descDates[i].Month(), descDates[i].Day(), 0, 0, 0, 0, time.UTC)
		if prev.AddDate(0, 0, -1).Equal(cur) {
			run++
		} else {
			if activeFromToday && current == 0 {
				current = run
			}
			if run > longest {
				longest = run
			}
			run = 1
		}
	}
	if activeFromToday && current == 0 {
		current = run
	}
	if run > longest {
		longest = run
	}
	return current, longest
}

func GetLeaderboard(ctx context.Context, pool *pgxpool.Pool, page, limit int, decorationsEnabled bool) ([]LeaderboardEntry, int, error) {
	var total int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM user_points`).Scan(&total); err != nil {
		return nil, 0, err
	}

	offset := (page - 1) * limit
	rows, err := pool.Query(
		ctx,
		`SELECT ROW_NUMBER() OVER (ORDER BY up.real_points DESC, up.user_id ASC),
		        u.id, u.username, u.avatar_url, u.banner_url, u.role,
		        u.avatar_decoration, u.banner_theme, u.nameplate_theme, u.profile_effect_url,
		        up.real_points, up.total_points, up.tier, up.streak_days, up.longest_streak
		 FROM user_points up
		 JOIN users u ON u.id = up.user_id
		 ORDER BY up.real_points DESC, up.user_id ASC
		 LIMIT $1 OFFSET $2`,
		limit, offset,
	)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	entries := make([]LeaderboardEntry, 0)
	for rows.Next() {
		var e LeaderboardEntry
		if err := rows.Scan(
			&e.Rank, &e.UserID, &e.Username, &e.AvatarURL, &e.BannerURL, &e.Role,
			&e.Customizations.AvatarDecoration, &e.Customizations.BannerTheme,
			&e.Customizations.NameplateTheme, &e.Customizations.ProfileEffectURL,
			&e.RealPoints, &e.TotalPoints, &e.Tier, &e.Streak, &e.LongestStreak,
		); err != nil {
			return nil, 0, err
		}
		if !decorationsEnabled {
			e.Customizations.AvatarDecoration = nil
		}
		e.RoleFlags = ResolveRoleFlags(e.Role)
		e.IsInfinite = BoolFlag(e.Role == "owner" || e.Role == "app_owner")
		if e.IsInfinite {
			e.DisplayPoints = "∞"
		} else {
			e.DisplayPoints = strconv.FormatInt(e.RealPoints, 10)
		}
		e.BonusTag = ResolveBonusTag(e.Role)
		e.Badges = badges.Resolve(e.Role, e.Tier, e.TotalPoints)
		entries = append(entries, e)
	}
	return entries, total, rows.Err()
}

type BatchPointsEntry struct {
	UserID        int64    `json:"user_id"`
	RealPoints    int64    `json:"real_points"`
	TotalPoints   int64    `json:"total_points"`
	DisplayPoints string   `json:"display_points"`
	IsInfinite    BoolFlag `json:"is_infinite"`
	Tier          string   `json:"tier"`
}

func GetBatchUserPoints(ctx context.Context, pool *pgxpool.Pool, userIDs []int64) (map[int64]BatchPointsEntry, error) {
	rows, err := pool.Query(
		ctx,
		`SELECT u.id, u.role, COALESCE(up.real_points, 0), COALESCE(up.total_points, 0), COALESCE(up.tier, 'newcomer')
		 FROM users u
		 LEFT JOIN user_points up ON up.user_id = u.id
		 WHERE u.id = ANY($1)`,
		userIDs,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make(map[int64]BatchPointsEntry, len(userIDs))
	for rows.Next() {
		var uid int64
		var role string
		var e BatchPointsEntry
		if err := rows.Scan(&uid, &role, &e.RealPoints, &e.TotalPoints, &e.Tier); err != nil {
			return nil, err
		}
		e.UserID = uid
		e.IsInfinite = BoolFlag(role == "owner" || role == "app_owner")
		if e.IsInfinite {
			e.DisplayPoints = "∞"
		} else {
			e.DisplayPoints = strconv.FormatInt(e.TotalPoints, 10)
		}
		out[uid] = e
	}
	return out, rows.Err()
}

func ClaimOrSpendRewardPoints(ctx context.Context, pool *pgxpool.Pool, userID int64, refID, kind string, amount int) (*UserPointsSummary, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	cfg := loadPointsConfigQuerier(ctx, tx)
	if amount <= 0 {
		if kind == "spend" {
			return nil, errors.New("amount must be positive")
		}
		amount = cfg.PerAd
		if amount <= 0 {
			amount = 10
		}
	}

	if _, err := tx.Exec(
		ctx,
		`INSERT INTO user_point_rewards (user_id, ref_id, kind, points) VALUES ($1, $2, $3, $4)`,
		userID, refID, kind, amount,
	); err != nil {
		if IsUniqueViolation(err) {
			return nil, ErrDuplicateRewardClaim
		}
		return nil, err
	}

	summary, err := calculateUserPointsWithConfig(ctx, tx, cfg, userID, true, true)
	if err != nil {
		return nil, err
	}

	if kind == "spend" {
		if !summary.IsInfinite && summary.TotalPoints < int64(amount) {
			return nil, ErrInsufficientPoints
		}
		if _, err := tx.Exec(
			ctx,
			`UPDATE user_points SET points_spent = points_spent + $2 WHERE user_id = $1`,
			userID, amount,
		); err != nil {
			return nil, err
		}
	} else {
		if _, err := tx.Exec(
			ctx,
			`UPDATE user_points SET points_bonus = points_bonus + $2 WHERE user_id = $1`,
			userID, amount,
		); err != nil {
			return nil, err
		}
	}

	updated, err := calculateUserPointsWithConfig(ctx, tx, cfg, userID, true, true)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return updated, nil
}

func AdjustUserPoints(ctx context.Context, pool *pgxpool.Pool, targetUserID, actorID int64, delta int64, reason string) (*UserPointsSummary, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	cleanReason := strings.TrimSpace(reason)
	if cleanReason == "" {
		cleanReason = "staff adjustment"
	}

	if _, err := tx.Exec(
		ctx,
		`INSERT INTO user_point_adjustments (user_id, actor_id, points, reason) VALUES ($1, $2, $3, $4)`,
		targetUserID, actorID, delta, cleanReason,
	); err != nil {
		return nil, err
	}

	summary, err := CalculateAndSaveUserPointsTx(ctx, tx, targetUserID)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return summary, nil
}
