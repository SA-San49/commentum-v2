package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"

	"commentum/internal/db"
	"commentum/internal/discord"
	"commentum/internal/notify"
	"commentum/internal/providers"

	"github.com/jackc/pgx/v5/pgxpool"
)

type DiscordHandler struct {
	pool     *pgxpool.Pool
	settings *db.SettingsStore
	service  *discord.Service
	notifier *notify.Service
}

func NewDiscordHandler(pool *pgxpool.Pool, settings *db.SettingsStore, service *discord.Service, notifier *notify.Service) *DiscordHandler {
	return &DiscordHandler{pool: pool, settings: settings, service: service, notifier: notifier}
}

type discordInteraction struct {
	Type      int    `json:"type"`
	GuildID   string `json:"guild_id"`
	ChannelID string `json:"channel_id"`
	Member    *struct {
		User struct {
			ID       string `json:"id"`
			Username string `json:"username"`
			Avatar   string `json:"avatar"`
		} `json:"user"`
	} `json:"member"`
	User *struct {
		ID       string `json:"id"`
		Username string `json:"username"`
		Avatar   string `json:"avatar"`
	} `json:"user"`
	Data *struct {
		Name     string `json:"name"`
		CustomID string `json:"custom_id"`
		Options  []struct {
			Name  string `json:"name"`
			Type  int    `json:"type"`
			Value any    `json:"value"`
		} `json:"options"`
	} `json:"data"`
}

func (h *DiscordHandler) Interactions(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeError(w, http.StatusBadRequest, "failed to read body")
		return
	}

	sig := r.Header.Get("X-Signature-Ed25519")
	ts := r.Header.Get("X-Signature-Timestamp")
	if !h.service.VerifyRequest(sig, ts, body) {
		http.Error(w, "invalid signature", http.StatusUnauthorized)
		return
	}

	var ix discordInteraction
	if err := json.Unmarshal(body, &ix); err != nil {
		http.Error(w, "invalid payload", http.StatusBadRequest)
		return
	}

	if ix.Type == 1 {
		writeJSON(w, http.StatusOK, map[string]int{"type": 1})
		return
	}
	if ix.Data == nil || (ix.Type != 2 && ix.Type != 3) {
		writeDiscordText(w, "Unsupported interaction type.", true)
		return
	}

	discordID, discordName, discordAvatar := extractDiscordActor(ix)
	if discordID == "" {
		writeDiscordText(w, "Could not identify Discord user.", true)
		return
	}

	ctx := r.Context()
	if ix.Type == 3 {
		h.handleButtonInteraction(ctx, w, ix.Data.CustomID, discordID)
		return
	}
	opts := make(map[string]any, len(ix.Data.Options))
	for _, o := range ix.Data.Options {
		opts[o.Name] = o.Value
	}
	cmd := ix.Data.Name

	if cmd == "help" {
		writeDiscordEmbed(w, discord.Embed{
			Title:       "Commentum Bot Commands",
			Description: "User: `/link`, `/user`, `/comment`, `/stats`, `/mypoints`, `/leaderboard`\nMod+: `/queue`, `/resolve`, `/warn`, `/unwarn`, `/mute`, `/unmute`, `/pin`, `/unpin`, `/lock`, `/unlock`, `/delete`\nAdmin+: `/ban`, `/unban`, `/points_give`, `/points_deduct`, `/promote`, `/requests`, `/approve_request`, `/reject_request`\nSuperAdmin+: `/config`",
			Color:       0x5865F2,
		}, true)
		return
	}

	if cmd == "link" {
		prov, ok := providers.NormalizeProvider(optString(opts, "provider"))
		pid := optString(opts, "provider_user_id")
		if !ok || pid == "" {
			writeDiscordText(w, "Provide valid `provider` and `provider_user_id`.", true)
			return
		}
		u, err := db.LinkDiscordUser(ctx, h.pool, discordID, discordName, discordAvatar, prov, pid)
		if err != nil {
			if errors.Is(err, db.ErrUserNotFound) {
				writeDiscordText(w, "No Commentum user found for that provider account yet. Log in via an app first.", true)
				return
			}
			writeDiscordText(w, "Failed to link Discord account.", true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Linked Discord to Commentum user **%s** (`#%d`, role: `%s`).", u.Username, u.ID, u.Role), true)
		return
	}

	if cmd == "stats" {
		st, err := db.GetSystemStats(ctx, h.pool)
		if err != nil {
			writeDiscordText(w, "Failed to fetch stats.", true)
			return
		}
		writeDiscordEmbed(w, discord.Embed{
			Title: "Commentum Stats",
			Color: 0x57F287,
			Fields: []discord.EmbedField{
				{Name: "Users", Value: fmt.Sprintf("%d", st.TotalUsers), Inline: true},
				{Name: "Clients", Value: fmt.Sprintf("%d", st.TotalClients), Inline: true},
				{Name: "Comments", Value: fmt.Sprintf("%d", st.TotalComments), Inline: true},
				{Name: "Votes", Value: fmt.Sprintf("%d", st.TotalVotes), Inline: true},
				{Name: "Pending Reports", Value: fmt.Sprintf("%d", st.PendingReports), Inline: true},
				{Name: "Banned / Muted", Value: fmt.Sprintf("%d / %d", st.BannedUsers, st.MutedUsers), Inline: true},
			},
		}, false)
		return
	}

	if cmd == "leaderboard" {
		entries, _, err := db.GetLeaderboard(ctx, h.pool, 1, 10, true)
		if err != nil {
			writeDiscordText(w, "Failed to load leaderboard.", true)
			return
		}
		var sb strings.Builder
		for _, e := range entries {
			sb.WriteString(fmt.Sprintf("**#%d** %s — `%s` pts (%s)\n", e.Rank, e.Username, e.DisplayPoints, e.Tier))
		}
		if sb.Len() == 0 {
			sb.WriteString("No entries yet.")
		}
		writeDiscordEmbed(w, discord.Embed{Title: "Leaderboard (Top 10)", Description: sb.String(), Color: 0xFFD700}, false)
		return
	}

	if cmd == "user" {
		uid := optInt64(opts, "user_id")
		u, err := db.GetUserProfile(ctx, h.pool, uid)
		if err != nil {
			writeDiscordText(w, "User not found.", true)
			return
		}
		writeDiscordEmbed(w, discord.Embed{
			Title: fmt.Sprintf("%s (#%d)", u.Username, u.ID),
			Color: 0x5865F2,
			Fields: []discord.EmbedField{
				{Name: "Role", Value: u.Role, Inline: true},
				{Name: "Primary", Value: u.PrimaryProvider, Inline: true},
				{Name: "Warnings", Value: fmt.Sprintf("%d", u.Restrictions.Warnings), Inline: true},
				{Name: "Banned / Muted", Value: fmt.Sprintf("%v / %v", u.Restrictions.Banned, u.Restrictions.Muted), Inline: true},
			},
		}, false)
		return
	}

	if cmd == "comment" {
		cid := optInt64(opts, "comment_id")
		c, err := db.GetCommentByID(ctx, h.pool, cid, nil, true)
		if err != nil {
			writeDiscordText(w, "Comment not found.", true)
			return
		}
		authorName := "[deleted]"
		if c.Author != nil {
			authorName = fmt.Sprintf("%s (#%d)", c.Author.Username, c.Author.ID)
		}
		writeDiscordEmbed(w, discord.Embed{
			Title:       fmt.Sprintf("Comment #%d", c.ID),
			Description: c.Content,
			Color:       0x5865F2,
			Fields: []discord.EmbedField{
				{Name: "Author", Value: authorName, Inline: true},
				{Name: "Score", Value: fmt.Sprintf("%d (+%d/-%d)", c.VoteScore, c.Upvotes, c.Downvotes), Inline: true},
				{Name: "Pinned / Locked", Value: fmt.Sprintf("%v / %v", c.Pinned, c.Locked), Inline: true},
			},
		}, false)
		return
	}

	// Commands below require the Discord user to be linked to a Commentum account
	actor, err := db.FindUserByDiscordID(ctx, h.pool, discordID)
	if err != nil {
		writeDiscordText(w, "Link your account first using `/link`.", true)
		return
	}

	if cmd == "mypoints" {
		sum, err := db.GetUserPoints(ctx, h.pool, actor.ID, true)
		if err != nil {
			writeDiscordText(w, "Failed to load points.", true)
			return
		}
		writeDiscordEmbed(w, discord.Embed{
			Title: fmt.Sprintf("%s — Points", actor.Username),
			Color: 0xFFD700,
			Fields: []discord.EmbedField{
				{Name: "Balance", Value: sum.DisplayPoints, Inline: true},
				{Name: "Tier", Value: sum.Tier, Inline: true},
				{Name: "Streak", Value: fmt.Sprintf("%d days (best %d)", sum.Streak, sum.LongestStreak), Inline: true},
			},
		}, true)
		return
	}

	// Moderator+ commands
	if !db.IsStaffRole(actor.Role) {
		writeDiscordText(w, "Insufficient permissions (moderator+ required).", true)
		return
	}

	h.handleStaffSlashCommand(ctx, w, ix.GuildID, cmd, opts, actor)
}

func (h *DiscordHandler) handleStaffSlashCommand(ctx context.Context, w http.ResponseWriter, guildID, cmd string, opts map[string]any, actor *db.UserProfile) {
	switch cmd {
	case "queue":
		items, total, err := db.GetReportsQueue(ctx, h.pool, "pending", 1, 10)
		if err != nil {
			writeDiscordText(w, "Failed to load queue.", true)
			return
		}
		var sb strings.Builder
		for _, it := range items {
			sb.WriteString(fmt.Sprintf("• Report **#%d** on Comment **#%d** (`%s`) by %s\n", it.ID, it.CommentID, it.Reason, it.ReporterUsername))
		}
		if sb.Len() == 0 {
			sb.WriteString("Queue is clear.")
		}
		writeDiscordEmbed(w, discord.Embed{Title: fmt.Sprintf("Pending Reports (%d)", total), Description: sb.String(), Color: 0xFEE75C}, true)

	case "resolve":
		rid := optInt64(opts, "report_id")
		res := optString(opts, "resolution")
		notes := optString(opts, "notes")
		rep, err := db.ResolveReport(ctx, h.pool, rid, actor.ID, res, notes, false)
		if err != nil {
			writeDiscordText(w, "Resolve failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Report #%d marked `%s`.", rep.ID, rep.Status), true)

	case "warn":
		res, err := db.WarnUser(ctx, h.pool, optInt64(opts, "user_id"), actor, optString(opts, "reason"), h.settings.Get(ctx))
		if err != nil {
			writeDiscordText(w, "Warn failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Warned **%s** (warnings: %d). %s", res.User.Username, res.WarningsCount, res.AutoAction), false)

	case "unwarn":
		u, err := db.UnwarnUser(ctx, h.pool, optInt64(opts, "user_id"), actor, optString(opts, "reason"))
		if err != nil {
			writeDiscordText(w, "Unwarn failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Removed warning from **%s** (warnings: %d).", u.Username, u.Restrictions.Warnings), false)

	case "mute":
		hrs := int(optInt64(opts, "hours"))
		u, err := db.MuteUser(ctx, h.pool, optInt64(opts, "user_id"), actor, hrs, optString(opts, "reason"))
		if err != nil {
			writeDiscordText(w, "Mute failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Muted **%s** for %dh.", u.Username, hrs), false)

	case "unmute":
		u, err := db.UnmuteUser(ctx, h.pool, optInt64(opts, "user_id"), actor, optString(opts, "reason"))
		if err != nil {
			writeDiscordText(w, "Unmute failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Unmuted **%s**.", u.Username), false)

	case "pin", "unpin":
		c, err := db.SetCommentPinned(ctx, h.pool, optInt64(opts, "comment_id"), actor.ID, cmd == "pin", optString(opts, "reason"))
		if err != nil {
			writeDiscordText(w, "Failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Comment #%d pinned=%v.", c.ID, c.Pinned), false)

	case "lock", "unlock":
		c, err := db.SetCommentLocked(ctx, h.pool, optInt64(opts, "comment_id"), actor.ID, cmd == "lock", optString(opts, "reason"))
		if err != nil {
			writeDiscordText(w, "Failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Comment #%d locked=%v.", c.ID, c.Locked), false)

	case "delete":
		c, err := db.DeleteComment(ctx, h.pool, optInt64(opts, "comment_id"), actor, optString(opts, "reason"))
		if err != nil {
			writeDiscordText(w, "Delete failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Comment #%d deleted.", c.ID), false)

	case "ban", "unban":
		if db.RoleRank(actor.Role) < db.RoleRank("admin") {
			writeDiscordText(w, "Admin+ role required.", true)
			return
		}
		if cmd == "ban" {
			hrs := int(optInt64(opts, "hours"))
			u, err := db.BanUser(ctx, h.pool, optInt64(opts, "user_id"), actor, hrs, optString(opts, "reason"), false)
			if err != nil {
				writeDiscordText(w, "Ban failed: "+err.Error(), true)
				return
			}
			writeDiscordText(w, fmt.Sprintf("Banned **%s**.", u.Username), false)
		} else {
			u, err := db.UnbanUser(ctx, h.pool, optInt64(opts, "user_id"), actor, optString(opts, "reason"))
			if err != nil {
				writeDiscordText(w, "Unban failed: "+err.Error(), true)
				return
			}
			writeDiscordText(w, fmt.Sprintf("Unbanned **%s**.", u.Username), false)
		}

	case "points_give", "points_deduct":
		if db.RoleRank(actor.Role) < db.RoleRank("admin") {
			writeDiscordText(w, "Admin+ role required.", true)
			return
		}
		delta := optInt64(opts, "points")
		if cmd == "points_deduct" {
			delta = -delta
		}
		sum, err := db.AdjustUserPoints(ctx, h.pool, optInt64(opts, "user_id"), actor.ID, delta, optString(opts, "reason"))
		if err != nil {
			writeDiscordText(w, "Points adjustment failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Updated points for user #%d → `%s`.", sum.UserID, sum.DisplayPoints), false)

	case "promote":
		if db.RoleRank(actor.Role) < db.RoleRank("admin") {
			writeDiscordText(w, "Admin+ role required.", true)
			return
		}
		u, err := db.ChangeUserRole(ctx, h.pool, optInt64(opts, "user_id"), actor, optString(opts, "role"), optString(opts, "reason"))
		if err != nil {
			writeDiscordText(w, "Role update failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Updated **%s** role to `%s`.", u.Username, u.Role), false)

	case "requests":
		if db.RoleRank(actor.Role) < db.RoleRank("admin") {
			writeDiscordText(w, "Admin+ role required.", true)
			return
		}
		items, total, err := db.ListAccessRequestsAdmin(ctx, h.pool, "pending", "", 1, 10)
		if err != nil {
			writeDiscordText(w, "Failed to load access requests.", true)
			return
		}
		var sb strings.Builder
		for _, it := range items {
			target := ptrOrDash(it.AppName)
			if it.RequestType == "role_access" {
				target = "role:" + ptrOrDash(it.RequestedRole)
			}
			sb.WriteString(fmt.Sprintf("**#%d** `%s` by **%s** (#%d) — %s\n", it.ID, it.RequestType, it.Username, it.UserID, target))
		}
		if sb.Len() == 0 {
			sb.WriteString("No pending access requests.")
		}
		writeDiscordEmbed(w, discord.Embed{Title: fmt.Sprintf("Pending Access Requests (%d)", total), Description: sb.String(), Color: 0x5865F2}, true)

	case "approve_request", "reject_request":
		if db.RoleRank(actor.Role) < db.RoleRank("admin") {
			writeDiscordText(w, "Admin+ role required.", true)
			return
		}
		approve := cmd == "approve_request"
		reqID := optInt64(opts, "request_id")
		updated, client, _, err := ReviewAndNotifyAccessRequest(ctx, h.pool, h.service, h.notifier, reqID, actor, approve, optString(opts, "notes"), true)
		if err != nil {
			writeDiscordText(w, "Review failed: "+err.Error(), true)
			return
		}
		if approve && client != nil {
			writeDiscordText(w, fmt.Sprintf("Approved app request **#%d** (`%s`, `%d` RPM). Token DM'd to requester if Discord-linked.", updated.ID, client.Name, client.RateLimitRPM), false)
		} else {
			writeDiscordText(w, fmt.Sprintf("Request **#%d** marked `%s` by %s.", updated.ID, updated.Status, actor.Username), false)
		}

	case "config":
		if db.RoleRank(actor.Role) < db.RoleRank("super_admin") {
			writeDiscordText(w, "Super Admin+ role required.", true)
			return
		}
		if guildID == "" {
			writeDiscordText(w, "Must be run inside a Discord server.", true)
			return
		}
		act := optStringPtr(opts, "activity_channel_id")
		upd := optStringPtr(opts, "updates_channel_id")
		mod := optStringPtr(opts, "moderation_channel_id")
		cli := optStringPtr(opts, "clients_channel_id")
		rol := optStringPtr(opts, "role_requests_channel_id")
		cfg, err := db.UpsertDiscordServerConfig(ctx, h.pool, guildID, "", act, upd, mod, cli, rol, nil, nil)
		if err != nil {
			writeDiscordText(w, "Failed to save config.", true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Updated Discord channels for guild `%s`.", cfg.GuildID), true)

	default:
		writeDiscordText(w, "Unknown command.", true)
	}
}

func (h *DiscordHandler) handleButtonInteraction(ctx context.Context, w http.ResponseWriter, customID, discordID string) {
	approve := strings.HasPrefix(customID, "req_approve:")
	reject := strings.HasPrefix(customID, "req_reject:")
	if !approve && !reject {
		writeDiscordText(w, "Unknown button action.", true)
		return
	}

	rawID := strings.TrimPrefix(strings.TrimPrefix(customID, "req_approve:"), "req_reject:")
	reqID, err := strconv.ParseInt(strings.TrimSpace(rawID), 10, 64)
	if err != nil || reqID <= 0 {
		writeDiscordText(w, "Invalid request ID.", true)
		return
	}

	actor, err := db.FindUserByDiscordID(ctx, h.pool, discordID)
	if err != nil {
		writeDiscordText(w, "Link your Commentum account first with `/link`.", true)
		return
	}
	if db.RoleRank(actor.Role) < db.RoleRank("admin") {
		writeDiscordText(w, "Admin+ role required to review requests.", true)
		return
	}

	_, _, reviewedEmbed, err := ReviewAndNotifyAccessRequest(ctx, h.pool, h.service, h.notifier, reqID, actor, approve, "", false)
	if err != nil {
		writeDiscordText(w, "Could not review request: "+err.Error(), true)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"type": 7,
		"data": map[string]any{
			"embeds":     []discord.Embed{reviewedEmbed},
			"components": []any{},
		},
	})
}

func (h *DiscordHandler) SyncCommands(w http.ResponseWriter, r *http.Request) {
	if err := h.service.SyncGlobalCommands(r.Context()); err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "message": "discord global commands synced"})
}

func extractDiscordActor(ix discordInteraction) (string, string, string) {
	if ix.Member != nil && ix.Member.User.ID != "" {
		return ix.Member.User.ID, ix.Member.User.Username, ix.Member.User.Avatar
	}
	if ix.User != nil && ix.User.ID != "" {
		return ix.User.ID, ix.User.Username, ix.User.Avatar
	}
	return "", "", ""
}

func optString(opts map[string]any, key string) string {
	v, ok := opts[key]
	if !ok || v == nil {
		return ""
	}
	return strings.TrimSpace(fmt.Sprintf("%v", v))
}

func optStringPtr(opts map[string]any, key string) *string {
	s := optString(opts, key)
	if s == "" {
		return nil
	}
	return &s
}

func optInt64(opts map[string]any, key string) int64 {
	v, ok := opts[key]
	if !ok || v == nil {
		return 0
	}
	switch n := v.(type) {
	case float64:
		return int64(n)
	case int64:
		return n
	case int:
		return int64(n)
	default:
		var parsed int64
		fmt.Sscan(fmt.Sprintf("%v", v), &parsed)
		return parsed
	}
}

func writeDiscordText(w http.ResponseWriter, text string, ephemeral bool) {
	flags := 0
	if ephemeral {
		flags = 64
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"type": 4,
		"data": map[string]any{"content": text, "flags": flags},
	})
}

func writeDiscordEmbed(w http.ResponseWriter, embed discord.Embed, ephemeral bool) {
	flags := 0
	if ephemeral {
		flags = 64
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"type": 4,
		"data": map[string]any{"embeds": []discord.Embed{embed}, "flags": flags},
	})
}
