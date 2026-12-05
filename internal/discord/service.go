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

const discordUserAgent = "DiscordBot (https://commentum.duckdns.org, 3.0.0)"

type EmbedFooter struct {
	Text string `json:"text"`
}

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
	Footer      *EmbedFooter `json:"footer,omitempty"`
	Timestamp   string       `json:"timestamp,omitempty"`
}

type Button struct {
	Type     int    `json:"type"`
	Style    int    `json:"style"`
	Label    string `json:"label"`
	CustomID string `json:"custom_id"`
}

type ActionRow struct {
	Type       int      `json:"type"`
	Components []Button `json:"components"`
}

func RequestActionRow(requestID int64) []ActionRow {
	return []ActionRow{
		{
			Type: 1,
			Components: []Button{
				{Type: 2, Style: 3, Label: "Approve", CustomID: fmt.Sprintf("req_approve:%d", requestID)},
				{Type: 2, Style: 4, Label: "Reject", CustomID: fmt.Sprintf("req_reject:%d", requestID)},
			},
		},
	}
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
	s.DispatchClientAsync(eventType, 0, embed)
}

func (s *Service) DispatchClientAsync(eventType string, clientID int64, embed Embed) {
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
			// Developer Discord servers (client_id != nil) only receive events for their own app.
			if srv.ClientID != nil && *srv.ClientID > 0 && (clientID <= 0 || *srv.ClientID != clientID) {
				continue
			}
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
	case "vote_cast", "announcement_published", "comment_pinned", "comment_unpinned", "comment_locked", "comment_unlocked", "access_request_reviewed":
		if srv.UpdatesChannelID != nil {
			return *srv.UpdatesChannelID
		}
	case "client_app_requested":
		if srv.ClientsChannelID != nil {
			return *srv.ClientsChannelID
		}
	case "role_access_requested":
		if srv.RoleRequestsChannelID != nil {
			return *srv.RoleRequestsChannelID
		}
		if srv.ClientsChannelID != nil {
			return *srv.ClientsChannelID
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

func (s *Service) BotConfigured() bool {
	return s.botToken != ""
}

func (s *Service) doDiscordJSON(ctx context.Context, method, path string, body any, out any) error {
	if s.botToken == "" {
		return fmt.Errorf("DISCORD_BOT_TOKEN is not configured")
	}
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, "https://discord.com/api/v10"+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bot "+s.botToken)
	req.Header.Set("User-Agent", discordUserAgent)

	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return fmt.Errorf("discord API %s %s failed (%d): %s", method, path, resp.StatusCode, string(msg))
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	io.Copy(io.Discard, resp.Body)
	return nil
}

func (s *Service) sendChannelEmbed(ctx context.Context, channelID string, embed Embed) error {
	_, err := s.SendChannelMessage(ctx, channelID, embed, nil)
	return err
}

func (s *Service) SendChannelMessage(ctx context.Context, channelID string, embed Embed, components []ActionRow) (string, error) {
	if embed.Timestamp == "" {
		embed.Timestamp = time.Now().UTC().Format(time.RFC3339)
	}
	payload := map[string]any{
		"embeds": []Embed{embed},
	}
	if len(components) > 0 {
		payload["components"] = components
	}
	var res struct {
		ID string `json:"id"`
	}
	if err := s.doDiscordJSON(ctx, http.MethodPost, fmt.Sprintf("/channels/%s/messages", channelID), payload, &res); err != nil {
		return "", err
	}
	return res.ID, nil
}

func (s *Service) EditChannelMessage(ctx context.Context, channelID, messageID string, embed Embed, components []ActionRow) error {
	if channelID == "" || messageID == "" {
		return nil
	}
	if embed.Timestamp == "" {
		embed.Timestamp = time.Now().UTC().Format(time.RFC3339)
	}
	if components == nil {
		components = []ActionRow{}
	}
	payload := map[string]any{
		"embeds":     []Embed{embed},
		"components": components,
	}
	return s.doDiscordJSON(ctx, http.MethodPatch, fmt.Sprintf("/channels/%s/messages/%s", channelID, messageID), payload, nil)
}

func (s *Service) SendDirectMessage(ctx context.Context, discordUserID string, embed Embed) error {
	if discordUserID == "" || s.botToken == "" {
		return nil
	}
	var dm struct {
		ID string `json:"id"`
	}
	if err := s.doDiscordJSON(ctx, http.MethodPost, "/users/@me/channels", map[string]string{"recipient_id": discordUserID}, &dm); err != nil {
		return err
	}
	if dm.ID == "" {
		return nil
	}
	_, err := s.SendChannelMessage(ctx, dm.ID, embed, nil)
	return err
}

type DiscordUserProfile struct {
	ID                  string `json:"discord_user_id"`
	Username            string `json:"username"`
	GlobalName          string `json:"global_name,omitempty"`
	AvatarURL           string `json:"avatar_url,omitempty"`
	BannerURL           string `json:"banner_url,omitempty"`
	AvatarDecorationURL string `json:"avatar_decoration_url,omitempty"`
	BannerColor         string `json:"banner_color,omitempty"`
}

// LookupUser fetches a Discord user's profile and builds CDN URLs via the bot token.
func (s *Service) LookupUser(ctx context.Context, discordUserID string) (*DiscordUserProfile, error) {
	discordUserID = strings.TrimSpace(discordUserID)
	if discordUserID == "" || s.botToken == "" {
		return nil, fmt.Errorf("discord_user_id and bot token are required")
	}
	var raw struct {
		ID                   string `json:"id"`
		Username             string `json:"username"`
		GlobalName           string `json:"global_name"`
		Avatar               string `json:"avatar"`
		Banner               string `json:"banner"`
		BannerColor          string `json:"banner_color"`
		AvatarDecorationData *struct {
			Asset string `json:"asset"`
		} `json:"avatar_decoration_data"`
	}
	if err := s.doDiscordJSON(ctx, http.MethodGet, "/users/"+discordUserID, nil, &raw); err != nil {
		return nil, err
	}
	if raw.ID == "" {
		return nil, fmt.Errorf("discord user not found")
	}
	cdnAsset := func(folder, hash string) string {
		if hash == "" {
			return ""
		}
		ext := "png"
		if strings.HasPrefix(hash, "a_") {
			ext = "gif"
		}
		return fmt.Sprintf("https://cdn.discordapp.com/%s/%s/%s.%s", folder, raw.ID, hash, ext)
	}
	var decoURL string
	if raw.AvatarDecorationData != nil && raw.AvatarDecorationData.Asset != "" {
		decoURL = fmt.Sprintf("https://cdn.discordapp.com/avatar-decoration-presets/%s.png", raw.AvatarDecorationData.Asset)
	}
	return &DiscordUserProfile{
		ID:                  raw.ID,
		Username:            raw.Username,
		GlobalName:          raw.GlobalName,
		AvatarURL:           cdnAsset("avatars", raw.Avatar),
		BannerURL:           cdnAsset("banners", raw.Banner),
		AvatarDecorationURL: decoURL,
		BannerColor:         raw.BannerColor,
	}, nil
}

type GuildSetupResult struct {
	GuildID           string `json:"guild_id"`
	GuildName         string `json:"guild_name"`
	ModRoleID         string `json:"mod_role_id"`
	CategoryID        string `json:"category_id"`
	ActivityChannelID string `json:"activity_channel_id"`
	UpdatesChannelID  string `json:"updates_channel_id"`
	ModChannelID      string `json:"mod_channel_id"`
}

// SetupServerForApp idempotently creates the "Commentum Mod" role, "Commentum Logs" category,
// and 3 channels (#comment-feed, #comment-update, private #comment-mod) in a Discord server.
func (s *Service) SetupServerForApp(ctx context.Context, guildID, appName string, clientID *int64) (*GuildSetupResult, error) {
	if s.botToken == "" {
		return nil, fmt.Errorf("DISCORD_BOT_TOKEN is not configured")
	}
	guildID = strings.TrimSpace(guildID)
	if guildID == "" {
		return nil, fmt.Errorf("guild_id is required")
	}

	var guild struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if err := s.doDiscordJSON(ctx, http.MethodGet, "/guilds/"+guildID, nil, &guild); err != nil {
		return nil, fmt.Errorf("bot cannot access server %s (ensure bot is invited with Administrator permission): %w", guildID, err)
	}

	var roles []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if err := s.doDiscordJSON(ctx, http.MethodGet, "/guilds/"+guildID+"/roles", nil, &roles); err != nil {
		return nil, err
	}
	var modRoleID string
	for _, r := range roles {
		if strings.EqualFold(r.Name, "Commentum Mod") || strings.EqualFold(r.Name, "comment mod") {
			modRoleID = r.ID
			break
		}
	}
	if modRoleID == "" {
		var createdRole struct {
			ID string `json:"id"`
		}
		if err := s.doDiscordJSON(ctx, http.MethodPost, "/guilds/"+guildID+"/roles", map[string]any{
			"name":        "Commentum Mod",
			"color":       0x57F287,
			"hoist":       false,
			"mentionable": true,
			"reason":      "Auto-created by Commentum for app moderation (" + appName + ")",
		}, &createdRole); err != nil {
			return nil, fmt.Errorf("create Commentum Mod role: %w", err)
		}
		modRoleID = createdRole.ID
	}

	var channels []struct {
		ID       string  `json:"id"`
		Name     string  `json:"name"`
		Type     int     `json:"type"`
		ParentID *string `json:"parent_id"`
	}
	if err := s.doDiscordJSON(ctx, http.MethodGet, "/guilds/"+guildID+"/channels", nil, &channels); err != nil {
		return nil, err
	}

	var categoryID, feedCh, updateCh, modCh string
	for _, ch := range channels {
		if ch.Type == 4 && strings.EqualFold(ch.Name, "Commentum Logs") {
			categoryID = ch.ID
			break
		}
	}
	if categoryID == "" {
		var createdCat struct {
			ID string `json:"id"`
		}
		if err := s.doDiscordJSON(ctx, http.MethodPost, "/guilds/"+guildID+"/channels", map[string]any{
			"name": "Commentum Logs",
			"type": 4,
		}, &createdCat); err != nil {
			return nil, fmt.Errorf("create Commentum Logs category: %w", err)
		}
		categoryID = createdCat.ID
	}

	for _, ch := range channels {
		if ch.Type != 0 {
			continue
		}
		switch strings.ToLower(ch.Name) {
		case "comment-feed":
			feedCh = ch.ID
		case "comment-update":
			updateCh = ch.ID
		case "comment-mod":
			modCh = ch.ID
		}
	}

	ensureChannel := func(existingID, name string, private bool) (string, error) {
		if existingID != "" {
			return existingID, nil
		}
		body := map[string]any{
			"name":      name,
			"type":      0,
			"parent_id": categoryID,
		}
		if private {
			overwrites := []map[string]any{
				{"id": guildID, "type": 0, "allow": "0", "deny": "1024"},
				{"id": modRoleID, "type": 0, "allow": "66560", "deny": "0"},
			}
			if s.clientID != "" {
				overwrites = append(overwrites, map[string]any{"id": s.clientID, "type": 1, "allow": "84992", "deny": "0"})
			}
			body["permission_overwrites"] = overwrites
		}
		var created struct {
			ID string `json:"id"`
		}
		if err := s.doDiscordJSON(ctx, http.MethodPost, "/guilds/"+guildID+"/channels", body, &created); err != nil {
			return "", err
		}
		return created.ID, nil
	}

	var err error
	if feedCh, err = ensureChannel(feedCh, "comment-feed", false); err != nil {
		return nil, fmt.Errorf("create comment-feed: %w", err)
	}
	if updateCh, err = ensureChannel(updateCh, "comment-update", false); err != nil {
		return nil, fmt.Errorf("create comment-update: %w", err)
	}
	if modCh, err = ensureChannel(modCh, "comment-mod", true); err != nil {
		return nil, fmt.Errorf("create comment-mod: %w", err)
	}

	if _, err := db.SaveDiscordGuildAppSetup(ctx, s.pool, guildID, guild.Name, clientID, modRoleID, feedCh, updateCh, modCh); err != nil {
		return nil, err
	}

	return &GuildSetupResult{
		GuildID:           guildID,
		GuildName:         guild.Name,
		ModRoleID:         modRoleID,
		CategoryID:        categoryID,
		ActivityChannelID: feedCh,
		UpdatesChannelID:  updateCh,
		ModChannelID:      modCh,
	}, nil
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
	userAutoOpt := func(name, desc string, req bool) map[string]any {
		return map[string]any{"name": name, "description": desc, "type": 4, "required": req, "autocomplete": true}
	}
	boolOpt := func(name, desc string, req bool) map[string]any {
		return map[string]any{"name": name, "description": desc, "type": 5, "required": req}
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
		{"name": "link", "description": "Link your Discord account (pass tracker ID or leave ID empty for private token form)", "options": []any{
			providerOpt,
			strOpt("provider_user_id", "Your AniList/MAL/SIMKL user ID (optional: omit to paste token privately)", false),
		}},
		{"name": "request_app", "description": "Apply for an X-Api-Token for your app or site (opens private form)"},
		{"name": "request_role", "description": "Apply for moderator, admin, or super_admin access (opens private form)"},
		{"name": "myapp", "description": "View your approved app details or rotate X-Api-Token", "options": []any{
			boolOpt("rotate_token", "Set true to issue a fresh X-Api-Token", false),
		}},
		{"name": "setup", "description": "Auto-create Commentum Mod role and 3 log channels for this Discord server", "options": []any{
			strOpt("app_slug", "Your app slug (required only if you own multiple apps)", false),
		}},
		{"name": "user", "description": "View a Commentum user profile", "options": []any{userAutoOpt("user_id", "Commentum user (type username or ID)", true)}},
		{"name": "comment", "description": "Inspect a comment by ID", "options": []any{intOpt("comment_id", "Comment ID", true)}},
		{"name": "report", "description": "Report a comment for moderation", "options": []any{
			intOpt("comment_id", "Comment ID to report", true),
			map[string]any{"name": "reason", "description": "Report reason", "type": 3, "required": true, "choices": []map[string]string{
				{"name": "Spam", "value": "spam"},
				{"name": "Offensive", "value": "offensive"},
				{"name": "Harassment", "value": "harassment"},
				{"name": "Spoiler", "value": "spoiler"},
				{"name": "NSFW", "value": "nsfw"},
				{"name": "Off Topic", "value": "off_topic"},
				{"name": "Other", "value": "other"},
			}},
			strOpt("notes", "Optional additional details", false),
		}},
		{"name": "mypoints", "description": "Check your Commentum points and tier"},
		{"name": "points_check", "description": "Check points, tier, and streak for a user", "options": []any{
			userAutoOpt("user_id", "Target Commentum user", true),
		}},
		{"name": "leaderboard", "description": "View top Commentum users"},
		{"name": "announcements", "description": "View latest published Commentum announcements"},
		{"name": "customizations", "description": "View catalog summary or a user's equipped/unlocked customizations", "options": []any{
			userAutoOpt("user_id", "Optional Commentum user ID", false),
		}},
		{"name": "queue", "description": "View pending reported comments"},
		{"name": "modlog", "description": "View moderation audit history for a user", "options": []any{
			userAutoOpt("user_id", "Target Commentum user", true),
		}},
		{"name": "audit", "description": "View recent platform-wide moderation actions", "options": []any{
			intOpt("limit", "Number of entries (default 10, max 25)", false),
		}},
		{"name": "bans", "description": "List active banned or muted users", "options": []any{
			map[string]any{"name": "type", "description": "banned or muted", "type": 3, "required": false, "choices": []map[string]string{{"name": "Banned", "value": "banned"}, {"name": "Muted", "value": "muted"}}},
			intOpt("page", "Page number (default 1)", false),
		}},
		{"name": "purge", "description": "Soft-delete all live comments for a user (admin+)", "options": []any{
			userAutoOpt("user_id", "Target Commentum user", true),
			strOpt("reason", "Reason for purging comments", true),
			boolOpt("confirm", "Must be true to execute purge", false),
		}},
		{"name": "sync_status", "description": "View cross-service sync status and mapping counts (mod+)"},
		{"name": "notifications", "description": "View or toggle Discord event notifications for this guild (admin/super_admin+)", "options": []any{
			map[string]any{"name": "action", "description": "Action", "type": 3, "required": true, "choices": []map[string]string{{"name": "Status", "value": "status"}, {"name": "Turn ON", "value": "on"}, {"name": "Turn OFF", "value": "off"}}},
			strOpt("type", "Optional event type (or ALL for server switch)", false),
		}},
		{"name": "search_comments", "description": "Search comments across trackers", "options": []any{
			strOpt("query", "Search text inside comments", false),
			userAutoOpt("user_id", "Filter by author", false),
			map[string]any{"name": "tracker", "description": "Filter by tracker", "type": 3, "required": false, "choices": []map[string]string{
				{"name": "AniList", "value": "anilist"},
				{"name": "MyAnimeList", "value": "mal"},
				{"name": "SIMKL", "value": "simkl"},
			}},
			boolOpt("deleted_only", "Show deleted comments only", false),
		}},
		{"name": "warn", "description": "Warn a user", "options": []any{userAutoOpt("user_id", "User ID", true), strOpt("reason", "Reason", true)}},
		{"name": "unwarn", "description": "Remove a warning from a user", "options": []any{userAutoOpt("user_id", "User ID", true), strOpt("reason", "Reason", false)}},
		{"name": "mute", "description": "Mute a user", "options": []any{userAutoOpt("user_id", "User ID", true), intOpt("hours", "Duration in hours", true), strOpt("reason", "Reason", false)}},
		{"name": "unmute", "description": "Unmute a user", "options": []any{userAutoOpt("user_id", "User ID", true), strOpt("reason", "Reason", false)}},
		{"name": "ban", "description": "Ban a user", "options": []any{userAutoOpt("user_id", "User ID", true), strOpt("reason", "Reason", false), intOpt("hours", "Duration in hours (omit for permanent)", false)}},
		{"name": "unban", "description": "Unban a user", "options": []any{userAutoOpt("user_id", "User ID", true), strOpt("reason", "Reason", false)}},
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
		{"name": "points_give", "description": "Give points to a user", "options": []any{userAutoOpt("user_id", "User ID", true), intOpt("points", "Points to add", true), strOpt("reason", "Reason", false)}},
		{"name": "points_deduct", "description": "Deduct points from a user", "options": []any{userAutoOpt("user_id", "User ID", true), intOpt("points", "Points to deduct", true), strOpt("reason", "Reason", false)}},
		{"name": "promote", "description": "Promote a user role", "options": []any{
			userAutoOpt("user_id", "User ID", true),
			map[string]any{"name": "role", "description": "Target role", "type": 3, "required": true, "choices": []map[string]string{{"name": "User", "value": "user"}, {"name": "Moderator", "value": "moderator"}, {"name": "Admin", "value": "admin"}, {"name": "Super Admin", "value": "super_admin"}}},
			strOpt("reason", "Reason", false),
		}},
		{"name": "demote", "description": "Demote a user role", "options": []any{
			userAutoOpt("user_id", "User ID", true),
			map[string]any{"name": "role", "description": "Target role", "type": 3, "required": true, "choices": []map[string]string{{"name": "User", "value": "user"}, {"name": "Moderator", "value": "moderator"}, {"name": "Admin", "value": "admin"}}},
			strOpt("reason", "Reason", false),
		}},
		{"name": "requests", "description": "View pending app & role access requests (admin+)"},
		{"name": "approve_request", "description": "Approve an app or role access request", "options": []any{
			intOpt("request_id", "Access Request ID", true),
			strOpt("notes", "Optional review notes", false),
		}},
		{"name": "reject_request", "description": "Reject an app or role access request", "options": []any{
			intOpt("request_id", "Access Request ID", true),
			strOpt("notes", "Rejection reason / notes", false),
		}},
		{"name": "config", "description": "Configure Discord logging & request channels for this server", "options": []any{
			strOpt("activity_channel_id", "Channel ID for comment activity", false),
			strOpt("updates_channel_id", "Channel ID for votes/pins/announcements", false),
			strOpt("moderation_channel_id", "Channel ID for moderation logs", false),
			strOpt("clients_channel_id", "Channel ID for client & access requests", false),
			strOpt("role_requests_channel_id", "Optional separate channel ID for role requests", false),
		}},
		{"name": "sysconfig", "description": "View or update global system settings (super_admin+)", "options": []any{
			map[string]any{"name": "action", "description": "View or update settings", "type": 3, "required": true, "choices": []map[string]string{{"name": "View", "value": "view"}, {"name": "Update", "value": "update"}}},
			strOpt("key", "Setting key (required for update)", false),
			strOpt("value", "JSON value (e.g. true, 120, \"text\")", false),
		}},
	}

	return s.doDiscordJSON(ctx, http.MethodPut, fmt.Sprintf("/applications/%s/commands", s.clientID), commands, nil)
}
