package handlers

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"commentum/internal/auth"
	"commentum/internal/config"
	"commentum/internal/db"
	"commentum/internal/discord"
	"commentum/internal/middleware"
	"commentum/internal/notify"

	"github.com/jackc/pgx/v5/pgxpool"
)

type RequestsHandler struct {
	pool       *pgxpool.Pool
	cfg        *config.Config
	discordSvc *discord.Service
	notifier   *notify.Service
}

func NewRequestsHandler(pool *pgxpool.Pool, cfg *config.Config, discordSvc *discord.Service, notifier *notify.Service) *RequestsHandler {
	return &RequestsHandler{pool: pool, cfg: cfg, discordSvc: discordSvc, notifier: notifier}
}

type submitAppRequestBody struct {
	Name        string `json:"name"`
	Slug        string `json:"slug"`
	Description string `json:"description"`
	WebsiteURL  string `json:"website_url"`
	Platform    string `json:"platform"`
	ExpectedRPM int    `json:"expected_rpm"`
	Reason      string `json:"reason"`
	Contact     string `json:"contact"`
}

func (h *RequestsHandler) SubmitApp(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if rejectIfRestricted(w, user) {
		return
	}

	var req submitAppRequestBody
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if len(req.Name) < 2 || len(req.Name) > 80 {
		writeError(w, http.StatusBadRequest, "name must be between 2 and 80 characters")
		return
	}
	platform := strings.ToLower(strings.TrimSpace(req.Platform))
	if platform == "" {
		platform = "other"
	}
	if !validPlatforms[platform] {
		writeError(w, http.StatusBadRequest, "invalid platform (expected android, ios, desktop, web, bot, server, or other)")
		return
	}
	slug := strings.ToLower(strings.TrimSpace(req.Slug))
	if slug == "" {
		slug = generateSlug(req.Name)
	}
	if !slugPattern.MatchString(slug) {
		writeError(w, http.StatusBadRequest, "slug must be 3-50 lowercase alphanumeric characters or hyphens")
		return
	}
	if req.ExpectedRPM < 0 || req.ExpectedRPM > 1000000 {
		writeError(w, http.StatusBadRequest, "expected_rpm must be between 1 and 1000000")
		return
	}
	if strings.TrimSpace(req.Reason) == "" {
		writeError(w, http.StatusBadRequest, "reason is required")
		return
	}

	created, err := db.CreateAccessRequest(r.Context(), h.pool, db.CreateAccessRequestParams{
		UserID:         user.ID,
		CurrentRole:    user.Role,
		RequestType:    "client_app",
		AppName:        req.Name,
		AppSlug:        slug,
		AppDescription: strings.TrimSpace(req.Description),
		AppWebsiteURL:  strings.TrimSpace(req.WebsiteURL),
		AppPlatform:    platform,
		ExpectedRPM:    req.ExpectedRPM,
		Reason:         req.Reason,
		Contact:        req.Contact,
	})
	if err != nil {
		handleRequestCreateError(w, err)
		return
	}

	h.dispatchAccessRequestDiscordAsync(created, user)

	writeJSON(w, http.StatusCreated, map[string]any{
		"success": true,
		"request": created,
	})
}

type submitRoleRequestBody struct {
	RequestedRole string `json:"requested_role"`
	Reason        string `json:"reason"`
	Experience    string `json:"experience"`
	Contact       string `json:"contact"`
}

func (h *RequestsHandler) SubmitRole(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if rejectIfRestricted(w, user) {
		return
	}

	var req submitRoleRequestBody
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	role := strings.ToLower(strings.TrimSpace(req.RequestedRole))
	switch role {
	case "moderator", "admin", "super_admin":
	default:
		writeError(w, http.StatusBadRequest, "requested_role must be moderator, admin, or super_admin")
		return
	}
	if strings.TrimSpace(req.Reason) == "" {
		writeError(w, http.StatusBadRequest, "reason is required")
		return
	}

	created, err := db.CreateAccessRequest(r.Context(), h.pool, db.CreateAccessRequestParams{
		UserID:        user.ID,
		CurrentRole:   user.Role,
		RequestType:   "role_access",
		RequestedRole: role,
		Reason:        req.Reason,
		Experience:    req.Experience,
		Contact:       req.Contact,
	})
	if err != nil {
		handleRequestCreateError(w, err)
		return
	}

	h.dispatchAccessRequestDiscordAsync(created, user)

	writeJSON(w, http.StatusCreated, map[string]any{
		"success": true,
		"request": created,
	})
}

func (h *RequestsHandler) ListMine(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	items, err := db.ListUserAccessRequests(r.Context(), h.pool, user.ID, 50)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load requests")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "requests": items})
}

func (h *RequestsHandler) ListAdmin(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	status := strings.ToLower(strings.TrimSpace(q.Get("status")))
	reqType := strings.ToLower(strings.TrimSpace(q.Get("type")))
	page, limit := parsePagination(r, 25, 100)

	items, total, err := db.ListAccessRequestsAdmin(r.Context(), h.pool, status, reqType, page, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list access requests")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":  true,
		"requests": items,
		"total":    total,
		"page":     page,
		"limit":    limit,
	})
}

type reviewRequestBody struct {
	Notes string `json:"notes"`
}

func (h *RequestsHandler) Approve(w http.ResponseWriter, r *http.Request) {
	h.reviewHTTP(w, r, true)
}

func (h *RequestsHandler) Reject(w http.ResponseWriter, r *http.Request) {
	h.reviewHTTP(w, r, false)
}

func (h *RequestsHandler) reviewHTTP(w http.ResponseWriter, r *http.Request, approve bool) {
	actor, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	reqID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid request id")
		return
	}
	var body reviewRequestBody
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
			return
		}
	}

	updated, client, _, err := ReviewAndNotifyAccessRequest(r.Context(), h.pool, h.discordSvc, h.notifier, reqID, actor, approve, body.Notes, true)
	if err != nil {
		switch {
		case errors.Is(err, db.ErrRequestNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, db.ErrInvalidRequestState), errors.Is(err, db.ErrClientSlugExists):
			writeError(w, http.StatusConflict, err.Error())
		case errors.Is(err, db.ErrRoleHierarchy):
			writeError(w, http.StatusForbidden, "insufficient role hierarchy to review this request")
		default:
			writeError(w, http.StatusInternalServerError, "failed to review request")
		}
		return
	}

	resp := map[string]any{"success": true, "request": updated}
	if client != nil {
		resp["app"] = client
		resp["api_token"] = client.APIToken
	}
	writeJSON(w, http.StatusOK, resp)
}

func handleRequestCreateError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, db.ErrPendingRequestExists), errors.Is(err, db.ErrClientSlugExists):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, db.ErrAlreadyHasRole):
		writeError(w, http.StatusBadRequest, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, "failed to submit request")
	}
}

func (h *RequestsHandler) dispatchAccessRequestDiscordAsync(req *db.AccessRequest, applicant *db.UserProfile) {
	if h.discordSvc == nil || !h.discordSvc.BotConfigured() || req == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()

		guildID, chID := db.GetRequestChannel(ctx, h.pool, h.cfg.DiscordMainGuildID, h.cfg.DiscordClientsChannelID, req.RequestType)
		if chID == "" {
			return
		}
		pts, _ := db.GetUserPoints(ctx, h.pool, applicant.ID, false)
		discID, _ := db.FindDiscordIDByUserID(ctx, h.pool, applicant.ID)
		embed := BuildAccessRequestEmbed(req, applicant, pts, discID)
		msgID, err := h.discordSvc.SendChannelMessage(ctx, chID, embed, discord.RequestActionRow(req.ID))
		if err == nil && msgID != "" {
			_ = db.SetAccessRequestDiscordRef(ctx, h.pool, req.ID, guildID, chID, msgID)
		}
	}()
}

// BuildAccessRequestEmbed builds a full applicant summary embed for Discord channel review.
func BuildAccessRequestEmbed(req *db.AccessRequest, applicant *db.UserProfile, pts *db.UserPointsSummary, discordID string) discord.Embed {
	title := fmt.Sprintf("App Access Request #%d", req.ID)
	color := 0x5865F2
	if req.RequestType == "role_access" {
		roleLabel := "role"
		if req.RequestedRole != nil {
			roleLabel = *req.RequestedRole
		}
		title = fmt.Sprintf("Role Request #%d (%s)", req.ID, roleLabel)
		color = 0xFEE75C
	}

	linkedList := make([]string, 0, len(applicant.LinkedAccounts))
	for tracker, lp := range applicant.LinkedAccounts {
		linkedList = append(linkedList, fmt.Sprintf("%s: %s (`%s`)", tracker, lp.Username, lp.ProviderUserID))
	}
	if len(linkedList) == 0 {
		linkedList = append(linkedList, applicant.PrimaryProvider)
	}
	discordVal := "Not linked"
	if discordID != "" {
		discordVal = "<@" + discordID + ">"
	}
	ptsVal := "0"
	if pts != nil {
		ptsVal = fmt.Sprintf("%s (%s)", pts.DisplayPoints, pts.Tier)
	}

	fields := []discord.EmbedField{
		{Name: "Applicant", Value: fmt.Sprintf("%s (`#%d`)", applicant.Username, applicant.ID), Inline: true},
		{Name: "Current Role", Value: fmt.Sprintf("`%s`", applicant.Role), Inline: true},
		{Name: "Discord Link", Value: discordVal, Inline: true},
		{Name: "Linked Trackers", Value: strings.Join(linkedList, "\n"), Inline: false},
		{Name: "Points / Warnings", Value: fmt.Sprintf("%s | Warnings: %d", ptsVal, applicant.Restrictions.Warnings), Inline: true},
	}

	if req.RequestType == "client_app" {
		fields = append(fields,
			discord.EmbedField{Name: "App Name / Slug", Value: fmt.Sprintf("%s (`%s`)", ptrOrDash(req.AppName), ptrOrDash(req.AppSlug)), Inline: true},
			discord.EmbedField{Name: "Platform / RPM", Value: fmt.Sprintf("%s | `%d` RPM", ptrOrDash(req.AppPlatform), req.ExpectedRPM), Inline: true},
		)
		if req.AppWebsiteURL != nil && *req.AppWebsiteURL != "" {
			fields = append(fields, discord.EmbedField{Name: "Website / Repo", Value: *req.AppWebsiteURL, Inline: false})
		}
		if req.AppDescription != nil && *req.AppDescription != "" {
			fields = append(fields, discord.EmbedField{Name: "Description", Value: truncateStr(*req.AppDescription, 500), Inline: false})
		}
	} else {
		fields = append(fields,
			discord.EmbedField{Name: "Requested Role", Value: fmt.Sprintf("`%s`", ptrOrDash(req.RequestedRole)), Inline: true},
		)
		if req.Experience != nil && *req.Experience != "" {
			fields = append(fields, discord.EmbedField{Name: "Experience", Value: truncateStr(*req.Experience, 500), Inline: false})
		}
	}

	fields = append(fields, discord.EmbedField{Name: "Reason", Value: truncateStr(req.Reason, 700), Inline: false})
	if req.Contact != nil && *req.Contact != "" {
		fields = append(fields, discord.EmbedField{Name: "Contact", Value: truncateStr(*req.Contact, 200), Inline: true})
	}

	return discord.Embed{
		Title:  title,
		Color:  color,
		Fields: fields,
		Footer: &discord.EmbedFooter{Text: fmt.Sprintf("Status: %s | Review via buttons or /approve_request /reject_request", strings.ToUpper(req.Status))},
	}
}

func ReviewAndNotifyAccessRequest(ctx context.Context, pool *pgxpool.Pool, discordSvc *discord.Service, notifier *notify.Service, reqID int64, actor *db.UserProfile, approve bool, notes string, editChannelMsg bool) (*db.AccessRequest, *db.Client, discord.Embed, error) {
	var apiToken string
	if approve {
		tok, err := auth.GeneratePrefixedToken("cmt_", 24)
		if err != nil {
			return nil, nil, discord.Embed{}, err
		}
		apiToken = tok
	}

	updated, client, err := db.ReviewAccessRequest(ctx, pool, reqID, actor, approve, notes, apiToken)
	if err != nil {
		return nil, nil, discord.Embed{}, err
	}

	applicant, _ := db.GetUserProfile(ctx, pool, updated.UserID)
	pts, _ := db.GetUserPoints(ctx, pool, updated.UserID, false)
	discID, _ := db.FindDiscordIDByUserID(ctx, pool, updated.UserID)

	var reviewedEmbed discord.Embed
	if applicant != nil {
		reviewedEmbed = BuildAccessRequestEmbed(updated, applicant, pts, discID)
	} else {
		reviewedEmbed = discord.Embed{Title: fmt.Sprintf("Request #%d", updated.ID)}
	}
	if approve {
		reviewedEmbed.Color = 0x57F287
		reviewedEmbed.Title = "✅ APPROVED — " + reviewedEmbed.Title
	} else {
		reviewedEmbed.Color = 0xED4245
		reviewedEmbed.Title = "❌ REJECTED — " + reviewedEmbed.Title
	}
	reviewedEmbed.Footer = &discord.EmbedFooter{Text: fmt.Sprintf("Reviewed by %s (#%d)", actor.Username, actor.ID)}
	if strings.TrimSpace(notes) != "" {
		reviewedEmbed.Fields = append(reviewedEmbed.Fields, discord.EmbedField{Name: "Review Notes", Value: strings.TrimSpace(notes), Inline: false})
	}

	if editChannelMsg && discordSvc != nil && updated.DiscordChannelID != nil && updated.DiscordMessageID != nil {
		_ = discordSvc.EditChannelMessage(ctx, *updated.DiscordChannelID, *updated.DiscordMessageID, reviewedEmbed, []discord.ActionRow{})
	}

	if notifier != nil {
		evType := "access_request_rejected"
		title := "Request Rejected"
		body := fmt.Sprintf("Your %s request (#%d) was rejected by %s.", updated.RequestType, updated.ID, actor.Username)
		if approve {
			evType = "access_request_approved"
			title = "Request Approved"
			if client != nil {
				body = fmt.Sprintf("Your app '%s' was approved! Visit /v1/developer/apps or check your Discord DM for your X-Api-Token.", client.Name)
			} else if updated.RequestedRole != nil {
				body = fmt.Sprintf("Your request for role '%s' was approved by %s.", *updated.RequestedRole, actor.Username)
			}
		}
		if strings.TrimSpace(notes) != "" {
			body += " Notes: " + strings.TrimSpace(notes)
		}
		uid := actor.ID
		notifier.DispatchAsync(notify.Event{
			Type:         evType,
			TargetUserID: updated.UserID,
			ActorID:      &uid,
			ActorName:    actor.Username,
			Title:        title,
			Body:         body,
		})
	}

	if discordSvc != nil && discID != "" {
		dm := discord.Embed{
			Title: reviewedEmbed.Title,
			Color: reviewedEmbed.Color,
		}
		if approve && client != nil {
			dm.Description = fmt.Sprintf("Your app **%s** (`%s`) is now active and you have been granted `app_owner`.\n\n**X-Api-Token:** ||`%s`||\nKeep this token private and pass it in the `X-Api-Token` header (`%d` RPM).", client.Name, client.Slug, client.APIToken, client.RateLimitRPM)
		} else if approve && updated.RequestedRole != nil {
			dm.Description = fmt.Sprintf("Your role request has been approved! Your new role is **`%s`**.", *updated.RequestedRole)
		} else {
			dm.Description = "Your access request was reviewed and rejected."
		}
		if strings.TrimSpace(notes) != "" {
			dm.Fields = []discord.EmbedField{{Name: "Notes", Value: strings.TrimSpace(notes)}}
		}
		go func(target string, msg discord.Embed) {
			dmCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			_ = discordSvc.SendDirectMessage(dmCtx, target, msg)
		}(discID, dm)
	}

	return updated, client, reviewedEmbed, nil
}

func ptrOrDash(s *string) string {
	if s == nil || strings.TrimSpace(*s) == "" {
		return "-"
	}
	return *s
}

func truncateStr(s string, max int) string {
	s = strings.TrimSpace(s)
	if len(s) <= max {
		return s
	}
	return s[:max-3] + "..."
}
