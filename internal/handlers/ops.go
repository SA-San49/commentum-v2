package handlers

import (
	"crypto/subtle"
	"encoding/csv"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"commentum/internal/auth"
	"commentum/internal/config"
	"commentum/internal/dantotsu"
	"commentum/internal/db"
	"commentum/internal/middleware"

	"github.com/jackc/pgx/v5/pgxpool"
)

type OpsHandler struct {
	pool     *pgxpool.Pool
	settings *db.SettingsStore
	cfg      *config.Config
	dan      *dantotsu.Service
}

func NewOpsHandler(pool *pgxpool.Pool, settings *db.SettingsStore, cfg *config.Config, dan *dantotsu.Service) *OpsHandler {
	return &OpsHandler{pool: pool, settings: settings, cfg: cfg, dan: dan}
}

func (h *OpsHandler) DantotsuStatus(w http.ResponseWriter, r *http.Request) {
	mappings, tokens, err := db.GetDantotsuSyncStatus(r.Context(), h.pool)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load dantotsu sync status")
		return
	}
	enabled := h.dan != nil && h.dan.Enabled()
	rateLimited := h.dan != nil && h.dan.IsRateLimited()
	writeJSON(w, http.StatusOK, map[string]any{
		"success":         true,
		"enabled":         enabled,
		"rate_limited":    rateLimited,
		"mapped_comments": mappings,
		"cached_tokens":   tokens,
	})
}

func (h *OpsHandler) Stats(w http.ResponseWriter, r *http.Request) {
	stats, err := db.GetSystemStats(r.Context(), h.pool)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load stats")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "stats": stats})
}

func (h *OpsHandler) GetSettings(w http.ResponseWriter, r *http.Request) {
	all, err := db.ListAllSettings(r.Context(), h.pool)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load settings")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "settings": all})
}

func (h *OpsHandler) UpdateSettings(w http.ResponseWriter, r *http.Request) {
	var updates map[string]json.RawMessage
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&updates); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON object")
		return
	}
	if len(updates) == 0 {
		writeError(w, http.StatusBadRequest, "at least one setting key is required")
		return
	}

	for k, v := range updates {
		cleanKey := strings.TrimSpace(k)
		if cleanKey == "" {
			continue
		}
		if err := db.UpsertSetting(r.Context(), h.pool, cleanKey, v); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to update setting: "+cleanKey)
			return
		}
	}
	h.settings.Invalidate()

	all, err := db.ListAllSettings(r.Context(), h.pool)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "settings updated but failed to reload")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "settings": all})
}

type mediaMappingsRequest struct {
	Mappings []db.MediaMappingInput `json:"mappings"`
}

func (h *OpsHandler) UpsertMediaMappings(w http.ResponseWriter, r *http.Request) {
	var req mediaMappingsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	if len(req.Mappings) == 0 || len(req.Mappings) > 2000 {
		writeError(w, http.StatusBadRequest, "mappings must contain between 1 and 2000 entries")
		return
	}

	applied, err := db.UpsertMediaMappings(r.Context(), h.pool, req.Mappings)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to upsert media mappings")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "applied": applied})
}

func (h *OpsHandler) ListApps(w http.ResponseWriter, r *http.Request) {
	status := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("status")))
	switch status {
	case "", "pending", "active", "suspended", "revoked":
	default:
		writeError(w, http.StatusBadRequest, "invalid status filter (expected pending, active, suspended, or revoked)")
		return
	}

	page, limit := parsePagination(r, 50, 200)
	items, total, err := db.ListAllClientsWithOwners(r.Context(), h.pool, status, page, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load apps registry")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"apps":    items,
		"total":   total,
		"page":    page,
		"limit":   limit,
	})
}

type adminCreateAppRequest struct {
	Name         string `json:"name"`
	Slug         string `json:"slug"`
	Description  string `json:"description"`
	WebsiteURL   string `json:"website_url"`
	Platform     string `json:"platform"`
	OwnerUserID  *int64 `json:"owner_user_id"`
	RateLimitRPM int    `json:"rate_limit_rpm"`
}

func (h *OpsHandler) CreateApp(w http.ResponseWriter, r *http.Request) {
	var req adminCreateAppRequest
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

	if req.OwnerUserID != nil && *req.OwnerUserID <= 0 {
		writeError(w, http.StatusBadRequest, "owner_user_id must be a positive integer")
		return
	}
	if req.RateLimitRPM < 0 || req.RateLimitRPM > 1000000 {
		writeError(w, http.StatusBadRequest, "rate_limit_rpm must be between 1 and 1000000")
		return
	}

	if actor, hasActor := middleware.UserFromContext(r.Context()); hasActor {
		if req.OwnerUserID == nil || *req.OwnerUserID == 0 {
			uid := actor.ID
			req.OwnerUserID = &uid
		} else if actor.Role != "owner" && *req.OwnerUserID != actor.ID {
			if targetOwner, oerr := db.GetUserProfile(r.Context(), h.pool, *req.OwnerUserID); oerr == nil {
				if !db.CanModerate(actor.Role, targetOwner.Role) {
					writeError(w, http.StatusForbidden, "cannot assign app ownership to equal or higher role")
					return
				}
			}
		}
	}

	apiToken, err := auth.GeneratePrefixedToken("cmt_", 24)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to generate api_token")
		return
	}

	app, err := db.CreateAppByAdmin(r.Context(), h.pool, db.CreateAppParams{
		OwnerUserID:  req.OwnerUserID,
		Name:         req.Name,
		Slug:         slug,
		Description:  strings.TrimSpace(req.Description),
		WebsiteURL:   strings.TrimSpace(req.WebsiteURL),
		Platform:     platform,
		APIToken:     apiToken,
		RateLimitRPM: req.RateLimitRPM,
	})
	if err != nil {
		switch {
		case errors.Is(err, db.ErrUserNotFound):
			writeError(w, http.StatusNotFound, "owner user not found")
		case errors.Is(err, db.ErrClientSlugExists):
			writeError(w, http.StatusConflict, "app slug already exists")
		default:
			writeError(w, http.StatusInternalServerError, "failed to create app")
		}
		return
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"success":   true,
		"app":       app,
		"api_token": apiToken,
	})
}

type adminUpdateAppRequest struct {
	Name         *string `json:"name"`
	Description  *string `json:"description"`
	WebsiteURL   *string `json:"website_url"`
	Platform     *string `json:"platform"`
	Status       *string `json:"status"`
	RateLimitRPM *int    `json:"rate_limit_rpm"`
	OwnerUserID  *int64  `json:"owner_user_id"`
}

func (h *OpsHandler) UpdateApp(w http.ResponseWriter, r *http.Request) {
	appID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid app id")
		return
	}
	var req adminUpdateAppRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	if req.Name != nil {
		n := strings.TrimSpace(*req.Name)
		if len(n) < 2 || len(n) > 80 {
			writeError(w, http.StatusBadRequest, "name must be between 2 and 80 characters")
			return
		}
		req.Name = &n
	}
	if req.Description != nil {
		d := strings.TrimSpace(*req.Description)
		req.Description = &d
	}
	if req.WebsiteURL != nil {
		u := strings.TrimSpace(*req.WebsiteURL)
		req.WebsiteURL = &u
	}
	if req.Platform != nil {
		p := strings.ToLower(strings.TrimSpace(*req.Platform))
		if !validPlatforms[p] {
			writeError(w, http.StatusBadRequest, "invalid platform")
			return
		}
		req.Platform = &p
	}
	if req.Status != nil {
		s := strings.ToLower(strings.TrimSpace(*req.Status))
		switch s {
		case "pending", "active", "suspended", "revoked":
		default:
			writeError(w, http.StatusBadRequest, "status must be pending, active, suspended, or revoked")
			return
		}
		req.Status = &s
	}
	if req.RateLimitRPM != nil && (*req.RateLimitRPM <= 0 || *req.RateLimitRPM > 1000000) {
		writeError(w, http.StatusBadRequest, "rate_limit_rpm must be between 1 and 1000000")
		return
	}
	if req.OwnerUserID != nil && *req.OwnerUserID <= 0 {
		writeError(w, http.StatusBadRequest, "owner_user_id must be a positive integer")
		return
	}
	if req.Name == nil && req.Description == nil && req.WebsiteURL == nil && req.Platform == nil &&
		req.Status == nil && req.RateLimitRPM == nil && req.OwnerUserID == nil {
		writeError(w, http.StatusBadRequest, "at least one field is required")
		return
	}

	if err := h.checkAppManageAuthority(r, appID); err != nil {
		if errors.Is(err, db.ErrClientNotFound) {
			writeError(w, http.StatusNotFound, "app not found")
			return
		}
		writeError(w, http.StatusForbidden, err.Error())
		return
	}

	updated, err := db.AdminUpdateApp(r.Context(), h.pool, appID, db.AdminUpdateAppParams{
		Name:         req.Name,
		Description:  req.Description,
		WebsiteURL:   req.WebsiteURL,
		Platform:     req.Platform,
		Status:       req.Status,
		RateLimitRPM: req.RateLimitRPM,
		OwnerUserID:  req.OwnerUserID,
	})
	if err != nil {
		switch {
		case errors.Is(err, db.ErrUserNotFound):
			writeError(w, http.StatusNotFound, "owner user not found")
		case errors.Is(err, db.ErrClientNotFound):
			writeError(w, http.StatusNotFound, "app not found")
		default:
			writeError(w, http.StatusInternalServerError, "failed to update app")
		}
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"app":     updated,
	})
}

func (h *OpsHandler) RotateAppToken(w http.ResponseWriter, r *http.Request) {
	appID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid app id")
		return
	}
	if err := h.checkAppManageAuthority(r, appID); err != nil {
		if errors.Is(err, db.ErrClientNotFound) {
			writeError(w, http.StatusNotFound, "app not found")
			return
		}
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	newToken, err := auth.GeneratePrefixedToken("cmt_", 24)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to generate api_token")
		return
	}
	updated, err := db.RotateClientAPIToken(r.Context(), h.pool, appID, newToken)
	if err != nil {
		if errors.Is(err, db.ErrClientNotFound) {
			writeError(w, http.StatusNotFound, "app not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to rotate api_token")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":   true,
		"app":       updated,
		"api_token": newToken,
	})
}

func (h *OpsHandler) BackupCommentsCSV(w http.ResponseWriter, r *http.Request) {
	if !h.authorizeBackup(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	rows, err := db.ExportCommentsBackup(r.Context(), h.pool)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to export comments")
		return
	}

	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="commentum-comments-backup.csv"`)
	w.WriteHeader(http.StatusOK)

	cw := csv.NewWriter(w)
	_ = cw.Write([]string{
		"id", "media_id", "user_id", "username", "client_id", "tracker", "parent_id",
		"depth", "content", "tag", "labels", "pinned", "locked", "edit_count",
		"deleted_at", "moderation_action", "upvotes", "downvotes", "vote_score",
		"original_language", "created_at",
	})

	for _, row := range rows {
		parentStr, tagStr, deletedStr, modStr, langStr := "", "", "", "", ""
		if row.ParentID != nil {
			parentStr = strconv.FormatInt(*row.ParentID, 10)
		}
		if row.Tag != nil {
			tagStr = strconv.Itoa(*row.Tag)
		}
		if row.DeletedAt != nil {
			deletedStr = row.DeletedAt.UTC().Format(time.RFC3339)
		}
		if row.ModerationAction != nil {
			modStr = *row.ModerationAction
		}
		if row.OriginalLanguage != nil {
			langStr = *row.OriginalLanguage
		}
		_ = cw.Write([]string{
			strconv.FormatInt(row.ID, 10),
			strconv.FormatInt(row.MediaID, 10),
			strconv.FormatInt(row.UserID, 10),
			row.Username,
			strconv.FormatInt(row.ClientID, 10),
			row.SourceProvider,
			parentStr,
			strconv.Itoa(row.Depth),
			row.Content,
			tagStr,
			strings.Join(row.Labels, "|"),
			strconv.FormatBool(row.Pinned),
			strconv.FormatBool(row.Locked),
			strconv.Itoa(row.EditCount),
			deletedStr,
			modStr,
			strconv.Itoa(row.Upvotes),
			strconv.Itoa(row.Downvotes),
			strconv.Itoa(row.VoteScore),
			langStr,
			row.CreatedAt.UTC().Format(time.RFC3339),
		})
	}
	cw.Flush()
}

func (h *OpsHandler) authorizeBackup(r *http.Request) bool {
	if h.cfg.BackupToken != "" {
		tok := strings.TrimSpace(r.Header.Get("X-Backup-Token"))
		if tok == "" {
			if raw := r.Header.Get("Authorization"); strings.HasPrefix(raw, "Bearer ") {
				tok = strings.TrimSpace(strings.TrimPrefix(raw, "Bearer "))
			}
		}
		if len(tok) == len(h.cfg.BackupToken) && subtle.ConstantTimeCompare([]byte(tok), []byte(h.cfg.BackupToken)) == 1 {
			return true
		}
	}
	if raw := r.Header.Get("Authorization"); strings.HasPrefix(raw, "Bearer ") {
		tok := strings.TrimSpace(strings.TrimPrefix(raw, "Bearer "))
		if claims, err := auth.VerifyJWT(h.cfg.JWTSecret, tok); err == nil {
			if u, uerr := db.GetUserProfile(r.Context(), h.pool, claims.UserID); uerr == nil {
				return db.RoleRank(u.Role) >= db.RoleRank("super_admin")
			}
		}
	}
	return false
}

func (h *OpsHandler) ListDiscordServers(w http.ResponseWriter, r *http.Request) {
	servers, err := db.ListAllDiscordServers(r.Context(), h.pool)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list discord servers")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "servers": servers})
}

type updateDiscordServerRequest struct {
	UserActivityChannelID *string      `json:"user_activity_channel_id"`
	UpdatesChannelID      *string      `json:"updates_channel_id"`
	ModerationChannelID   *string      `json:"moderation_channel_id"`
	ClientsChannelID      *string      `json:"clients_channel_id"`
	RoleRequestsChannelID *string      `json:"role_requests_channel_id"`
	Enabled               *db.BoolFlag `json:"enabled"`
	NotificationTypes     []string     `json:"notification_types"`
}

func (h *OpsHandler) UpdateDiscordServer(w http.ResponseWriter, r *http.Request) {
	guildID := strings.TrimSpace(r.PathValue("guild_id"))
	if guildID == "" {
		writeError(w, http.StatusBadRequest, "guild_id is required")
		return
	}
	var req updateDiscordServerRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	var enabledBool *bool
	if req.Enabled != nil {
		b := bool(*req.Enabled)
		enabledBool = &b
	}
	updated, err := db.UpsertDiscordServerConfig(
		r.Context(), h.pool, guildID, "",
		req.UserActivityChannelID, req.UpdatesChannelID, req.ModerationChannelID,
		req.ClientsChannelID, req.RoleRequestsChannelID, enabledBool, req.NotificationTypes,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update discord server config")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "server": updated})
}

func (h *OpsHandler) checkAppManageAuthority(r *http.Request, appID int64) error {
	existing, err := db.GetClientByID(r.Context(), h.pool, appID)
	if err != nil {
		return err
	}
	actor, hasActor := middleware.UserFromContext(r.Context())
	if !hasActor || actor.Role == "owner" {
		return nil
	}
	if (existing.OwnerUserID == 0 || existing.Slug == db.DefaultClientSlug || existing.Slug == db.DevPortalSlug || existing.Slug == db.DantotsuSyncSlug) && db.RoleRank(actor.Role) < db.RoleRank("super_admin") {
		return errors.New("super_admin or owner role required to modify system apps")
	}
	if existing.OwnerUserID > 0 && existing.OwnerUserID != actor.ID {
		if ownerProfile, oerr := db.GetUserProfile(r.Context(), h.pool, existing.OwnerUserID); oerr == nil {
			if !db.CanModerate(actor.Role, ownerProfile.Role) {
				return errors.New("cannot modify an app owned by equal or higher role")
			}
		}
	}
	return nil
}
