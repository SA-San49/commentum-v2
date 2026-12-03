package db

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

type RuntimeSettings struct {
	SystemEnabled         bool
	VotingEnabled         bool
	DecorationsEnabled    bool
	ReportingEnabled      bool
	MaxNestingLevel       int
	BannedKeywords        []string
	CommentCooldownSec    int
	RateLimitCommentsMin  int
	RateLimitCommentsHour int
	RateLimitReportsMin   int
	RateLimitReportsHour  int
	MaxWarningsAutoMute   int
	MaxWarningsAutoBan    int
	DefaultMuteHours      int
}

type SettingsStore struct {
	pool      *pgxpool.Pool
	mu        sync.RWMutex
	cached    RuntimeSettings
	expiresAt time.Time
}

func NewSettingsStore(pool *pgxpool.Pool) *SettingsStore {
	return &SettingsStore{pool: pool}
}

func defaultSettings() RuntimeSettings {
	return RuntimeSettings{
		SystemEnabled:         true,
		VotingEnabled:         true,
		DecorationsEnabled:    true,
		ReportingEnabled:      true,
		MaxNestingLevel:       10,
		BannedKeywords:        nil,
		CommentCooldownSec:    5,
		RateLimitCommentsMin:  5,
		RateLimitCommentsHour: 20,
		RateLimitReportsMin:   3,
		RateLimitReportsHour:  10,
		MaxWarningsAutoMute:   5,
		MaxWarningsAutoBan:    10,
		DefaultMuteHours:      24,
	}
}

func (s *SettingsStore) Get(ctx context.Context) RuntimeSettings {
	now := time.Now()
	s.mu.RLock()
	if now.Before(s.expiresAt) {
		val := s.cached
		s.mu.RUnlock()
		return val
	}
	s.mu.RUnlock()

	cfg := defaultSettings()
	rows, err := s.pool.Query(ctx, `SELECT key, value FROM system_settings`)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var k string
			var raw []byte
			if err := rows.Scan(&k, &raw); err != nil {
				continue
			}
			switch k {
			case "system_enabled":
				_ = json.Unmarshal(raw, &cfg.SystemEnabled)
			case "voting_enabled":
				_ = json.Unmarshal(raw, &cfg.VotingEnabled)
			case "decorations_enabled":
				_ = json.Unmarshal(raw, &cfg.DecorationsEnabled)
			case "reporting_enabled":
				_ = json.Unmarshal(raw, &cfg.ReportingEnabled)
			case "max_nesting_level":
				_ = json.Unmarshal(raw, &cfg.MaxNestingLevel)
			case "banned_keywords":
				_ = json.Unmarshal(raw, &cfg.BannedKeywords)
			case "comment_cooldown_seconds":
				_ = json.Unmarshal(raw, &cfg.CommentCooldownSec)
			case "rate_limit_comments_per_minute":
				_ = json.Unmarshal(raw, &cfg.RateLimitCommentsMin)
			case "rate_limit_comments_per_hour":
				_ = json.Unmarshal(raw, &cfg.RateLimitCommentsHour)
			case "rate_limit_reports_per_minute":
				_ = json.Unmarshal(raw, &cfg.RateLimitReportsMin)
			case "rate_limit_reports_per_hour":
				_ = json.Unmarshal(raw, &cfg.RateLimitReportsHour)
			case "user_max_warnings_before_auto_mute":
				_ = json.Unmarshal(raw, &cfg.MaxWarningsAutoMute)
			case "user_max_warnings_before_auto_ban":
				_ = json.Unmarshal(raw, &cfg.MaxWarningsAutoBan)
			case "user_default_mute_duration_hours":
				_ = json.Unmarshal(raw, &cfg.DefaultMuteHours)
			}
		}
	}

	s.mu.Lock()
	s.cached = cfg
	s.expiresAt = now.Add(15 * time.Second)
	s.mu.Unlock()
	return cfg
}

func (s *SettingsStore) Invalidate() {
	s.mu.Lock()
	s.expiresAt = time.Time{}
	s.mu.Unlock()
}
