package discord

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"commentum/internal/config"
	"commentum/internal/db"

	"github.com/jackc/pgx/v5/pgxpool"
)

type EmbedField struct {
	Name   string `json:"name"`
	Value  string `json:"value"`
	Inline bool   `json:"inline,omitempty"`
}

type Embed struct {
	Title       string       `json:"title,omitempty"`
	Description string       `json:"description,omitempty"`
	Color       int          `json:"color,omitempty"`
	Fields      []EmbedField `json:"fields,omitempty"`
	Timestamp   string       `json:"timestamp,omitempty"`
}

type Service struct {
	pool      *pgxpool.Pool
	client    *http.Client
	botToken  string
	clientID  string
	publicKey ed25519.PublicKey
}

func NewService(pool *pgxpool.Pool, cfg *config.Config) *Service {
	s := &Service{
		pool:     pool,
		client:   &http.Client{Timeout: 10 * time.Second},
		botToken: strings.TrimSpace(cfg.DiscordBotToken),
		clientID: strings.TrimSpace(cfg.DiscordClientID),
	}
	if rawPK := strings.TrimSpace(cfg.DiscordPublicKey); rawPK != "" {
		if b, err := hex.DecodeString(rawPK); err == nil && len(b) == ed25519.PublicKeySize {
			s.publicKey = ed25519.PublicKey(b)
		} else {
			log.Printf("[discord] invalid DISCORD_PUBLIC_KEY")
		}
	}
	return s
}

func (s *Service) VerifyRequest(signatureHex, timestamp string, body []byte) bool {
	if len(s.publicKey) != ed25519.PublicKeySize || signatureHex == "" || timestamp == "" {
		return false
	}
	sig, err := hex.DecodeString(signatureHex)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return false
	}
	msg := make([]byte, 0, len(timestamp)+len(body))
	msg = append(msg, timestamp...)
	msg = append(msg, body...)
	return ed25519.Verify(s.publicKey, msg, sig)
}

func (s *Service) DispatchAsync(eventType string, embed Embed) {
	if s.botToken == "" {
		return
	}
	if embed.Timestamp == "" {
		embed.Timestamp = time.Now().UTC().Format(time.RFC3339)
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		servers, err := db.ListEnabledDiscordServers(ctx, s.pool)
		if err != nil || len(servers) == 0 {
			return
		}
		for _, srv := range servers {
			if len(srv.NotificationTypes) > 0 && !slices.Contains(srv.NotificationTypes, eventType) {
				continue
			}
			chID := pickChannelForEvent(srv, eventType)
			if chID == "" {
				continue
			}
			_ = s.sendChannelEmbed(ctx, chID, embed)
		}
	}()
}

func pickChannelForEvent(srv db.DiscordServerConfig, eventType string) string {
	switch eventType {
	case "comment_created", "comment_updated":
		if srv.UserActivityChannelID != nil {
			return *srv.UserActivityChannelID
		}
	case "vote_cast", "announcement_published", "comment_pinned", "comment_unpinned", "comment_locked", "comment_unlocked":
		if srv.UpdatesChannelID != nil {
			return *srv.UpdatesChannelID
		}
	default:
		if srv.ModerationChannelID != nil {
			return *srv.ModerationChannelID
		}
	}
	if srv.ModerationChannelID != nil {
		return *srv.ModerationChannelID
	}
	if srv.UpdatesChannelID != nil {
		return *srv.UpdatesChannelID
	}
	if srv.UserActivityChannelID != nil {
		return *srv.UserActivityChannelID
	}
	return ""
}

func (s *Service) sendChannelEmbed(ctx context.Context, channelID string, embed Embed) error {
	payload, _ := json.Marshal(map[string]any{"embeds": []Embed{embed}})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, fmt.Sprintf("https://discord.com/api/v10/channels/%s/messages", channelID), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bot "+s.botToken)

	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	io.Copy(io.Discard, resp.Body)
	return nil
}

func (s *Service) SyncGlobalCommands(ctx context.Context) error {
	if s.botToken == "" || s.clientID == "" {
		return fmt.Errorf("DISCORD_BOT_TOKEN and DISCORD_CLIENT_ID are required")
	}

	strOpt := func(name, desc string, req bool) map[string]any {
		return map[string]any{"name": name, "description": desc, "type": 3, "required": req}
	}
	intOpt := func(name, desc string, req bool) map[string]any {
		return map[string]any{"name": name, "description": desc, "type": 4, "required": req}
	}
	providerOpt := map[string]any{
		"name": "provider", "description": "Tracker provider", "type": 3, "required": true,
		"choices": []map[string]string{
			{"name": "AniList", "value": "anilist"},
			{"name": "MyAnimeList", "value": "mal"},
			{"name": "SIMKL", "value": "simkl"},
		},
	}

	commands := []map[string]any{
		{"name": "help", "description": "List available Commentum commands"},
		{"name": "stats", "description": "Show Commentum system statistics"},
		{"name": "link", "description": "Link your Discord account to your Commentum user", "options": []any{
			providerOpt,
			strOpt("provider_user_id", "Your AniList/MAL/SIMKL user ID", true),
		}},
		{"name": "user", "description": "View a Commentum user profile", "options": []any{intOpt("user_id", "Commentum user ID", true)}},
		{"name": "comment", "description": "Inspect a comment by ID", "options": []any{intOpt("comment_id", "Comment ID", true)}},
		{"name": "mypoints", "description": "Check your Commentum points and tier"},
		{"name": "leaderboard", "description": "View top Commentum users"},
		{"name": "queue", "description": "View pending reported comments"},
		{"name": "warn", "description": "Warn a user", "options": []any{intOpt("user_id", "User ID", true), strOpt("reason", "Reason", true)}},
		{"name": "unwarn", "description": "Remove a warning from a user", "options": []any{intOpt("user_id", "User ID", true), strOpt("reason", "Reason", false)}},
		{"name": "mute", "description": "Mute a user", "options": []any{intOpt("user_id", "User ID", true), intOpt("hours", "Duration in hours", true), strOpt("reason", "Reason", false)}},
		{"name": "unmute", "description": "Unmute a user", "options": []any{intOpt("user_id", "User ID", true), strOpt("reason", "Reason", false)}},
		{"name": "ban", "description": "Ban a user", "options": []any{intOpt("user_id", "User ID", true), strOpt("reason", "Reason", false), intOpt("hours", "Duration in hours (omit for permanent)", false)}},
		{"name": "unban", "description": "Unban a user", "options": []any{intOpt("user_id", "User ID", true), strOpt("reason", "Reason", false)}},
		{"name": "pin", "description": "Pin a comment", "options": []any{intOpt("comment_id", "Comment ID", true), strOpt("reason", "Reason", false)}},
		{"name": "unpin", "description": "Unpin a comment", "options": []any{intOpt("comment_id", "Comment ID", true), strOpt("reason", "Reason", false)}},
		{"name": "lock", "description": "Lock a comment thread", "options": []any{intOpt("comment_id", "Comment ID", true), strOpt("reason", "Reason", false)}},
		{"name": "unlock", "description": "Unlock a comment thread", "options": []any{intOpt("comment_id", "Comment ID", true), strOpt("reason", "Reason", false)}},
		{"name": "delete", "description": "Mod-delete a comment", "options": []any{intOpt("comment_id", "Comment ID", true), strOpt("reason", "Reason", false)}},
		{"name": "resolve", "description": "Resolve or dismiss a report", "options": []any{
			intOpt("report_id", "Report ID", true),
			map[string]any{"name": "resolution", "description": "resolved or dismissed", "type": 3, "required": true, "choices": []map[string]string{{"name": "Resolved", "value": "resolved"}, {"name": "Dismissed", "value": "dismissed"}}},
			strOpt("notes", "Review notes", false),
		}},
		{"name": "points_give", "description": "Give points to a user", "options": []any{intOpt("user_id", "User ID", true), intOpt("points", "Points to add", true), strOpt("reason", "Reason", false)}},
		{"name": "points_deduct", "description": "Deduct points from a user", "options": []any{intOpt("user_id", "User ID", true), intOpt("points", "Points to deduct", true), strOpt("reason", "Reason", false)}},
		{"name": "promote", "description": "Change a user role", "options": []any{
			intOpt("user_id", "User ID", true),
			map[string]any{"name": "role", "description": "Target role", "type": 3, "required": true, "choices": []map[string]string{{"name": "User", "value": "user"}, {"name": "Moderator", "value": "moderator"}, {"name": "Admin", "value": "admin"}, {"name": "Super Admin", "value": "super_admin"}}},
			strOpt("reason", "Reason", false),
		}},
		{"name": "config", "description": "Configure Discord 3-channel logging for this server", "options": []any{
			strOpt("activity_channel_id", "Channel ID for comment activity", false),
			strOpt("updates_channel_id", "Channel ID for votes/pins/announcements", false),
			strOpt("moderation_channel_id", "Channel ID for moderation logs", false),
		}},
	}

	raw, _ := json.Marshal(commands)
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, fmt.Sprintf("https://discord.com/api/v10/applications/%s/commands", s.clientID), bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bot "+s.botToken)

	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return fmt.Errorf("discord sync failed (%d): %s", resp.StatusCode, string(body))
	}
	return nil
}
