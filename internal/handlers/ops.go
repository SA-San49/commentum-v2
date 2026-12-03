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

func (h *OpsHandler) ListClients(w http.ResponseWriter, r *http.Request) {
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
		writeError(w, http.StatusInternalServerError, "failed to load clients directory")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"clients": items,
		"total":   total,
		"page":    page,
		"limit":   limit,
	})
}

type adminUpdateClientRequest struct {
	Status       *string `json:"status"`
	RateLimitRPM *int    `json:"rate_limit_rpm"`
}

func (h *OpsHandler) UpdateClient(w http.ResponseWriter, r *http.Request) {
	clientID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid client id")
		return
	}
	var req adminUpdateClientRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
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
	if req.RateLimitRPM != nil && (*req.RateLimitRPM <= 0 || *req.RateLimitRPM > 100000) {
		writeError(w, http.StatusBadRequest, "rate_limit_rpm must be between 1 and 100000")
		return
	}
	if req.Status == nil && req.RateLimitRPM == nil {
		writeError(w, http.StatusBadRequest, "status or rate_limit_rpm is required")
		return
	}

	updated, err := db.AdminUpdateClient(r.Context(), h.pool, clientID, req.Status, req.RateLimitRPM)
	if err != nil {
		if errors.Is(err, db.ErrClientNotFound) {
			writeError(w, http.StatusNotFound, "client not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to update client")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"client":  updated,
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
		"id", "media_id", "user_id", "username", "client_id", "source_provider", "parent_id",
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
			return db.RoleRank(claims.Role) >= db.RoleRank("super_admin")
		}
	}
	return false
}
