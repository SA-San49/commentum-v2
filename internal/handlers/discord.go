package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"commentum/internal/auth"
	"commentum/internal/config"
	"commentum/internal/db"
	"commentum/internal/discord"
	"commentum/internal/middleware"
	"commentum/internal/notify"
	"commentum/internal/providers"

	"github.com/jackc/pgx/v5/pgxpool"
)

type DiscordHandler struct {
	pool     *pgxpool.Pool
	settings *db.SettingsStore
	cfg      *config.Config
	verifier *providers.Verifier
	service  *discord.Service
	notifier *notify.Service
}

func NewDiscordHandler(pool *pgxpool.Pool, settings *db.SettingsStore, cfg *config.Config, verifier *providers.Verifier, service *discord.Service, notifier *notify.Service) *DiscordHandler {
	return &DiscordHandler{pool: pool, settings: settings, cfg: cfg, verifier: verifier, service: service, notifier: notifier}
}

type discordInteraction struct {
	Type      int    `json:"type"`
	GuildID   string `json:"guild_id"`
	ChannelID string `json:"channel_id"`
	Member    *struct {
		Roles       []string `json:"roles"`
		Permissions string   `json:"permissions"`
		User        struct {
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
		Name       string `json:"name"`
		CustomID   string `json:"custom_id"`
		Options    []struct {
			Name  string `json:"name"`
			Type  int    `json:"type"`
			Value any    `json:"value"`
		} `json:"options"`
		Components []struct {
			Type       int `json:"type"`
			Components []struct {
				Type     int    `json:"type"`
				CustomID string `json:"custom_id"`
				Value    string `json:"value"`
			} `json:"components"`
		} `json:"components"`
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
	if ix.Data == nil || (ix.Type != 2 && ix.Type != 3 && ix.Type != 5) {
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
	if ix.Type == 5 {
		h.handleModalSubmit(ctx, w, ix, discordID, discordName, discordAvatar)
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
			Description: "User: `/link`, `/request_app`, `/request_role`, `/user`, `/comment`, `/stats`, `/mypoints`, `/leaderboard`\nDev App Owner: `/setup`, `/myapp`\nMod+: `/queue`, `/resolve`, `/delete`, `/pin`, `/unpin`, `/lock`, `/unlock` (Commentum Mod role works for own app)\nGlobal Mod/Admin+: `/warn`, `/unwarn`, `/mute`, `/unmute`, `/ban`, `/unban`, `/points_give`, `/points_deduct`, `/promote`, `/requests`, `/approve_request`, `/reject_request`\nSuperAdmin+: `/config`",
			Color:       0x5865F2,
		}, true)
		return
	}

	if cmd == "link" {
		prov, ok := providers.NormalizeProvider(optString(opts, "provider"))
		pid := optString(opts, "provider_user_id")
		if !ok {
			writeDiscordText(w, "Provide valid `provider` (anilist, mal, or simkl).", true)
			return
		}
		if pid == "" {
			writeDiscordModal(w, "modal_link_token:"+prov, "Link "+strings.ToUpper(prov)+" Account", []discordModalField{
				{CustomID: "access_token", Label: "Paste your " + prov + " OAuth access_token", Style: 2, Required: true, Placeholder: "Token is kept private and never posted in chat"},
			})
			return
		}
		u, err := db.LinkDiscordUser(ctx, h.pool, discordID, discordName, discordAvatar, prov, pid)
		if err != nil {
			if errors.Is(err, db.ErrUserNotFound) {
				writeDiscordText(w, "No Commentum user found for that ID yet. Leave `provider_user_id` empty on `/link` to paste your tracker token directly.", true)
				return
			}
			writeDiscordText(w, "Failed to link Discord account.", true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Linked Discord to Commentum user **%s** (`#%d`, flags: mod=%d admin=%d app_owner=%d).", u.Username, u.ID, u.IsMod, u.IsAdmin, u.IsAppOwner), true)
		return
	}

	if cmd == "request_app" {
		writeDiscordModal(w, "modal_request_app", "Request App X-Api-Token", []discordModalField{
			{CustomID: "app_name", Label: "App / Website Name", Style: 1, Required: true, Placeholder: "e.g. AnymeX"},
			{CustomID: "platform_website", Label: "Platform & Website (e.g. android | https://...)", Style: 1, Required: true, Placeholder: "android | https://example.app"},
			{CustomID: "discord_server_id", Label: "Your Discord Server ID (for auto-setup)", Style: 1, Required: false, Value: ix.GuildID, Placeholder: "Optional: paste server ID to auto-create mod role & channels"},
			{CustomID: "reason", Label: "Reason & Contact", Style: 2, Required: true, Placeholder: "Briefly describe your app and how to contact you"},
		})
		return
	}

	if cmd == "request_role" {
		writeDiscordModal(w, "modal_request_role", "Request Staff Role", []discordModalField{
			{CustomID: "requested_role", Label: "Role (moderator, admin, or super_admin)", Style: 1, Required: true, Placeholder: "moderator"},
			{CustomID: "reason", Label: "Why should you receive this role?", Style: 2, Required: true},
			{CustomID: "experience", Label: "Moderation Experience & Contact", Style: 2, Required: false},
		})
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

	if cmd == "myapp" {
		clients, err := db.ListClientsByOwner(ctx, h.pool, actor.ID)
		if err != nil || len(clients) == 0 {
			writeDiscordText(w, "You do not own any approved apps yet. Use `/request_app` or `POST /v1/requests/app` to apply.", true)
			return
		}
		rotate := optBool(opts, "rotate_token")
		if rotate {
			c := clients[0]
			newTok, gerr := auth.GeneratePrefixedToken("cmt_", 24)
			if gerr != nil {
				writeDiscordText(w, "Failed to generate new token.", true)
				return
			}
			updated, rerr := db.RotateClientAPIToken(ctx, h.pool, c.ID, newTok)
			if rerr != nil {
				writeDiscordText(w, "Failed to rotate X-Api-Token.", true)
				return
			}
			writeDiscordText(w, fmt.Sprintf("Rotated **%s** (`%s`, `%d` RPM).\n**New X-Api-Token:** ||`%s`||", updated.Name, updated.Slug, updated.RateLimitRPM, newTok), true)
			return
		}
		var sb strings.Builder
		for _, c := range clients {
			sb.WriteString(fmt.Sprintf("• **%s** (`%s`) — status: `%s`, limit: `%d` RPM\n", c.Name, c.Slug, c.Status, c.RateLimitRPM))
		}
		writeDiscordEmbed(w, discord.Embed{Title: "Your Approved Apps", Description: sb.String(), Color: 0x5865F2}, true)
		return
	}

	if cmd == "setup" {
		if ix.GuildID == "" {
			writeDiscordText(w, "Run `/setup` inside your Discord server.", true)
			return
		}
		if !hasDiscordGuildManagePerm(ix) && db.RoleRank(actor.Role) < db.RoleRank("super_admin") {
			writeDiscordText(w, "You need Discord `Administrator` or `Manage Server` permission in this server to run `/setup`.", true)
			return
		}
		var targetClientID *int64
		appName := "Commentum"
		if db.RoleRank(actor.Role) < db.RoleRank("super_admin") {
			owned, oerr := db.ListClientsByOwner(ctx, h.pool, actor.ID)
			if oerr != nil || len(owned) == 0 {
				writeDiscordText(w, "You need an approved app (`app_owner`) before running `/setup`. Apply with `/request_app` first.", true)
				return
			}
			slugFilter := strings.ToLower(optString(opts, "app_slug"))
			chosen := owned[0]
			if slugFilter != "" {
				found := false
				for _, c := range owned {
					if c.Slug == slugFilter {
						chosen = c
						found = true
						break
					}
				}
				if !found {
					writeDiscordText(w, "No approved app found matching `app_slug` `"+slugFilter+"`.", true)
					return
				}
			}
			cid := chosen.ID
			targetClientID = &cid
			appName = chosen.Name
		}
		res, serr := h.service.SetupServerForApp(ctx, ix.GuildID, appName, targetClientID)
		if serr != nil {
			writeDiscordText(w, "Server setup failed: "+serr.Error(), true)
			return
		}
		writeDiscordEmbed(w, discord.Embed{
			Title:       "Discord Auto-Setup Complete",
			Description: fmt.Sprintf("Server **%s** is now linked to **%s**.", res.GuildName, appName),
			Color:       0x57F287,
			Fields: []discord.EmbedField{
				{Name: "Mod Role Created", Value: fmt.Sprintf("<@&%s> (`Commentum Mod`)", res.ModRoleID), Inline: false},
				{Name: "Feed Channel", Value: "<#" + res.ActivityChannelID + ">", Inline: true},
				{Name: "Updates Channel", Value: "<#" + res.UpdatesChannelID + ">", Inline: true},
				{Name: "Private Mod Channel", Value: "<#" + res.ModChannelID + ">", Inline: true},
			},
		}, true)
		return
	}

	// Either global Commentum staff OR server-scoped Commentum Mod role (for that server's client_id)
	var scopedClientID *int64
	if !db.IsStaffRole(actor.Role) {
		if ix.GuildID != "" {
			srv, _ := db.GetDiscordServerByGuildID(ctx, h.pool, ix.GuildID)
			if srv != nil && srv.ClientID != nil && *srv.ClientID > 0 && isDiscordServerMod(ix, srv) {
				cid := *srv.ClientID
				scopedClientID = &cid
			}
		}
		if scopedClientID == nil {
			writeDiscordText(w, "Insufficient permissions (Commentum moderator+ or this server's `Commentum Mod` role required).", true)
			return
		}
	}

	h.handleStaffSlashCommand(ctx, w, ix.GuildID, cmd, opts, actor, scopedClientID)
}

func (h *DiscordHandler) handleStaffSlashCommand(ctx context.Context, w http.ResponseWriter, guildID, cmd string, opts map[string]any, actor *db.UserProfile, scopedClientID *int64) {
	isAppModOnly := scopedClientID != nil && *scopedClientID > 0
	checkCommentScope := func(commentID int64) bool {
		if !isAppModOnly {
			return true
		}
		c, err := db.GetCommentByID(ctx, h.pool, commentID, nil, false)
		return err == nil && c.ClientID == *scopedClientID
	}

	switch cmd {
	case "queue":
		items, total, err := db.GetReportsQueueScoped(ctx, h.pool, "pending", scopedClientID, 1, 10)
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
		if isAppModOnly {
			repItems, _, _ := db.GetReportsQueueScoped(ctx, h.pool, "pending", scopedClientID, 1, 100)
			found := false
			for _, it := range repItems {
				if it.ID == rid {
					found = true
					break
				}
			}
			if !found {
				writeDiscordText(w, "Report not found for your app scope.", true)
				return
			}
		}
		res := optString(opts, "resolution")
		notes := optString(opts, "notes")
		rep, err := db.ResolveReport(ctx, h.pool, rid, actor.ID, res, notes, false)
		if err != nil {
			writeDiscordText(w, "Resolve failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Report #%d marked `%s`.", rep.ID, rep.Status), true)

	case "warn":
		if isAppModOnly {
			writeDiscordText(w, "Global Commentum moderator+ required for global user warns.", true)
			return
		}
		res, err := db.WarnUser(ctx, h.pool, optInt64(opts, "user_id"), actor, optString(opts, "reason"), h.settings.Get(ctx))
		if err != nil {
			writeDiscordText(w, "Warn failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Warned **%s** (warnings: %d). %s", res.User.Username, res.WarningsCount, res.AutoAction), false)

	case "unwarn":
		if isAppModOnly {
			writeDiscordText(w, "Global Commentum moderator+ required.", true)
			return
		}
		u, err := db.UnwarnUser(ctx, h.pool, optInt64(opts, "user_id"), actor, optString(opts, "reason"))
		if err != nil {
			writeDiscordText(w, "Unwarn failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Removed warning from **%s** (warnings: %d).", u.Username, u.Restrictions.Warnings), false)

	case "mute":
		if isAppModOnly {
			writeDiscordText(w, "Global Commentum moderator+ required.", true)
			return
		}
		hrs := int(optInt64(opts, "hours"))
		u, err := db.MuteUser(ctx, h.pool, optInt64(opts, "user_id"), actor, hrs, optString(opts, "reason"))
		if err != nil {
			writeDiscordText(w, "Mute failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Muted **%s** for %dh.", u.Username, hrs), false)

	case "unmute":
		if isAppModOnly {
			writeDiscordText(w, "Global Commentum moderator+ required.", true)
			return
		}
		u, err := db.UnmuteUser(ctx, h.pool, optInt64(opts, "user_id"), actor, optString(opts, "reason"))
		if err != nil {
			writeDiscordText(w, "Unmute failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Unmuted **%s**.", u.Username), false)

	case "pin", "unpin":
		cid := optInt64(opts, "comment_id")
		if !checkCommentScope(cid) {
			writeDiscordText(w, "You can only pin/unpin comments belonging to your own app.", true)
			return
		}
		c, err := db.SetCommentPinned(ctx, h.pool, cid, actor.ID, cmd == "pin", optString(opts, "reason"))
		if err != nil {
			writeDiscordText(w, "Failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Comment #%d pinned=%v.", c.ID, c.Pinned), false)

	case "lock", "unlock":
		cid := optInt64(opts, "comment_id")
		if !checkCommentScope(cid) {
			writeDiscordText(w, "You can only lock/unlock comments belonging to your own app.", true)
			return
		}
		c, err := db.SetCommentLocked(ctx, h.pool, cid, actor.ID, cmd == "lock", optString(opts, "reason"))
		if err != nil {
			writeDiscordText(w, "Failed: "+err.Error(), true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Comment #%d locked=%v.", c.ID, c.Locked), false)

	case "delete":
		cid := optInt64(opts, "comment_id")
		c, err := db.DeleteCommentScoped(ctx, h.pool, cid, actor, scopedClientID, optString(opts, "reason"))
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
		outcome, err := ReviewAndNotifyAccessRequest(ctx, h.pool, h.service, h.notifier, reqID, actor, approve, optString(opts, "notes"), true)
		if err != nil {
			writeDiscordText(w, "Review failed: "+err.Error(), true)
			return
		}
		if approve && outcome.Client != nil {
			writeDiscordText(w, fmt.Sprintf("Approved app request **#%d** (`%s`, `%d` RPM). Token DM'd to requester if Discord-linked.", outcome.Request.ID, outcome.Client.Name, outcome.Client.RateLimitRPM), false)
		} else {
			writeDiscordText(w, fmt.Sprintf("Request **#%d** marked `%s` by %s.", outcome.Request.ID, outcome.Request.Status, actor.Username), false)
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

	outcome, err := ReviewAndNotifyAccessRequest(ctx, h.pool, h.service, h.notifier, reqID, actor, approve, "", false)
	if err != nil {
		writeDiscordText(w, "Could not review request: "+err.Error(), true)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"type": 7,
		"data": map[string]any{
			"embeds":     []discord.Embed{outcome.Embed},
			"components": []any{},
		},
	})
}

func (h *DiscordHandler) handleModalSubmit(ctx context.Context, w http.ResponseWriter, ix discordInteraction, discordID, discordName, discordAvatar string) {
	vals := extractModalValues(ix)
	cid := ix.Data.CustomID

	switch {
	case strings.HasPrefix(cid, "modal_link_token:"):
		prov := strings.TrimPrefix(cid, "modal_link_token:")
		tok := strings.TrimSpace(vals["access_token"])
		if tok == "" {
			writeDiscordText(w, "access_token is required.", true)
			return
		}
		user, err := middleware.AuthenticateTrackerToken(ctx, h.pool, h.verifier, h.cfg, prov, tok)
		if err != nil {
			writeDiscordText(w, "Token verification failed: "+err.Error(), true)
			return
		}
		acct := user.LinkedAccounts[prov]
		if _, err := db.LinkDiscordUser(ctx, h.pool, discordID, discordName, discordAvatar, prov, acct.ProviderUserID); err != nil {
			writeDiscordText(w, "Failed to save Discord link.", true)
			return
		}
		writeDiscordText(w, fmt.Sprintf("Verified & linked Discord to **%s** (`#%d`)!", user.Username, user.ID), true)

	case cid == "modal_request_app":
		actor, err := db.FindUserByDiscordID(ctx, h.pool, discordID)
		if err != nil {
			writeDiscordText(w, "Link your account first using `/link`.", true)
			return
		}
		appName := strings.TrimSpace(vals["app_name"])
		if len(appName) < 2 || len(appName) > 80 {
			writeDiscordText(w, "App name must be 2–80 characters.", true)
			return
		}
		plat, website := parsePlatformWebsite(vals["platform_website"])
		created, err := db.CreateAccessRequest(ctx, h.pool, db.CreateAccessRequestParams{
			UserID:          actor.ID,
			CurrentRole:     actor.Role,
			RequestType:     "client_app",
			AppName:         appName,
			AppSlug:         generateSlug(appName),
			AppWebsiteURL:   website,
			AppPlatform:     plat,
			ExpectedRPM:     10000,
			DiscordServerID: strings.TrimSpace(vals["discord_server_id"]),
			Reason:          vals["reason"],
		})
		if err != nil {
			writeDiscordText(w, "Request failed: "+err.Error(), true)
			return
		}
		DispatchAccessRequestDiscordAsync(h.pool, h.cfg, h.service, created, actor)
		writeDiscordText(w, fmt.Sprintf("Submitted App Access Request **#%d** for **%s**. Staff will review it in `#clients`!", created.ID, appName), true)

	case cid == "modal_request_role":
		actor, err := db.FindUserByDiscordID(ctx, h.pool, discordID)
		if err != nil {
			writeDiscordText(w, "Link your account first using `/link`.", true)
			return
		}
		role := strings.ToLower(strings.TrimSpace(vals["requested_role"]))
		if role != "moderator" && role != "admin" && role != "super_admin" {
			writeDiscordText(w, "Role must be `moderator`, `admin`, or `super_admin`.", true)
			return
		}
		created, err := db.CreateAccessRequest(ctx, h.pool, db.CreateAccessRequestParams{
			UserID:        actor.ID,
			CurrentRole:   actor.Role,
			RequestType:   "role_access",
			RequestedRole: role,
			Reason:        vals["reason"],
			Experience:    vals["experience"],
		})
		if err != nil {
			writeDiscordText(w, "Request failed: "+err.Error(), true)
			return
		}
		DispatchAccessRequestDiscordAsync(h.pool, h.cfg, h.service, created, actor)
		writeDiscordText(w, fmt.Sprintf("Submitted Role Request **#%d** for `%s`. Staff will review it soon!", created.ID, role), true)

	default:
		writeDiscordText(w, "Unknown modal submission.", true)
	}
}

type discordModalField struct {
	CustomID    string
	Label       string
	Style       int
	Required    bool
	Placeholder string
	Value       string
}

func writeDiscordModal(w http.ResponseWriter, customID, title string, fields []discordModalField) {
	rows := make([]map[string]any, 0, len(fields))
	for _, f := range fields {
		input := map[string]any{
			"type":      4,
			"custom_id": f.CustomID,
			"label":     f.Label,
			"style":     f.Style,
			"required":  f.Required,
		}
		if f.Placeholder != "" {
			input["placeholder"] = f.Placeholder
		}
		if f.Value != "" {
			input["value"] = f.Value
		}
		rows = append(rows, map[string]any{
			"type":       1,
			"components": []any{input},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"type": 9,
		"data": map[string]any{
			"custom_id":  customID,
			"title":      title,
			"components": rows,
		},
	})
}

func extractModalValues(ix discordInteraction) map[string]string {
	out := make(map[string]string)
	if ix.Data == nil {
		return out
	}
	for _, row := range ix.Data.Components {
		for _, comp := range row.Components {
			out[comp.CustomID] = strings.TrimSpace(comp.Value)
		}
	}
	return out
}

func hasDiscordGuildManagePerm(ix discordInteraction) bool {
	if ix.Member == nil || ix.Member.Permissions == "" {
		return false
	}
	p, err := strconv.ParseUint(ix.Member.Permissions, 10, 64)
	if err != nil {
		return false
	}
	return (p&0x8) != 0 || (p&0x20) != 0
}

func isDiscordServerMod(ix discordInteraction, srv *db.DiscordServerConfig) bool {
	if ix.Member == nil {
		return false
	}
	if hasDiscordGuildManagePerm(ix) {
		return true
	}
	if srv != nil && srv.ModRoleID != nil && *srv.ModRoleID != "" {
		return slices.Contains(ix.Member.Roles, *srv.ModRoleID)
	}
	return false
}

func optBool(opts map[string]any, key string) bool {
	v, ok := opts[key]
	if !ok || v == nil {
		return false
	}
	b, _ := v.(bool)
	return b
}

func parsePlatformWebsite(raw string) (string, string) {
	parts := strings.SplitN(raw, "|", 2)
	plat := strings.ToLower(strings.TrimSpace(parts[0]))
	if !validPlatforms[plat] {
		plat = "other"
	}
	website := ""
	if len(parts) > 1 {
		website = strings.TrimSpace(parts[1])
	}
	return plat, website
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
