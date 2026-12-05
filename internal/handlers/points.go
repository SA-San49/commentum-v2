package handlers

import (
	"errors"
	"net/http"
	"strings"

	"commentum/internal/auth"
	"commentum/internal/db"
	"commentum/internal/middleware"

	"github.com/jackc/pgx/v5/pgxpool"
)

type PointsHandler struct {
	pool     *pgxpool.Pool
	settings *db.SettingsStore
}

func NewPointsHandler(pool *pgxpool.Pool, settings *db.SettingsStore) *PointsHandler {
	return &PointsHandler{pool: pool, settings: settings}
}

func (h *PointsHandler) Config(w http.ResponseWriter, r *http.Request) {
	cfg := db.LoadPointsConfig(r.Context(), h.pool)
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "config": cfg})
}

func (h *PointsHandler) Leaderboard(w http.ResponseWriter, r *http.Request) {
	cfg := db.LoadPointsConfig(r.Context(), h.pool)
	if !cfg.Enabled {
		writeError(w, http.StatusServiceUnavailable, "points system is disabled")
		return
	}
	rt := h.settings.Get(r.Context())
	page, limit := parsePagination(r, 50, 100)

	entries, total, err := db.GetLeaderboard(r.Context(), h.pool, page, limit, rt.DecorationsEnabled)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load leaderboard")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":             true,
		"decorations_enabled": db.BoolFlag(rt.DecorationsEnabled),
		"leaderboard":         entries,
		"total":               total,
		"page":                page,
		"limit":               limit,
	})
}

func (h *PointsHandler) UserPoints(w http.ResponseWriter, r *http.Request) {
	cfg := db.LoadPointsConfig(r.Context(), h.pool)
	if !cfg.Enabled {
		writeError(w, http.StatusServiceUnavailable, "points system is disabled")
		return
	}

	targetID, errCode, errMsg := resolveTargetUserIDParam(r, h.pool, "tracker")
	if errCode != 0 {
		writeError(w, errCode, errMsg)
		return
	}

	viewer, hasViewer := middleware.UserFromContext(r.Context())
	includePrivate := hasViewer && (viewer.ID == targetID || db.IsStaffRole(viewer.Role))

	summary, err := db.GetUserPoints(r.Context(), h.pool, targetID, includePrivate)
	if err != nil {
		if errors.Is(err, db.ErrUserNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to calculate points")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "data": summary})
}

func (h *PointsHandler) Batch(w http.ResponseWriter, r *http.Request) {
	var req batchUserIDsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	if len(req.UserIDs) == 0 || len(req.UserIDs) > 100 {
		writeError(w, http.StatusBadRequest, "user_ids must contain between 1 and 100 IDs")
		return
	}

	users, err := db.GetBatchUserPoints(r.Context(), h.pool, req.UserIDs)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to fetch batch user points")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "users": users})
}

type claimPointsRequest struct {
	RefID  string `json:"ref_id"`
	Mode   string `json:"mode"`
	Points int    `json:"points"`
}

func (h *PointsHandler) Claim(w http.ResponseWriter, r *http.Request) {
	cfg := db.LoadPointsConfig(r.Context(), h.pool)
	if !cfg.Enabled {
		writeError(w, http.StatusServiceUnavailable, "points system is disabled")
		return
	}
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if rejectIfRestricted(w, user) {
		return
	}

	var req claimPointsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	kind := "earn"
	switch strings.ToLower(strings.TrimSpace(req.Mode)) {
	case "", "add", "earn", "increase":
		kind = "earn"
	case "deduct", "spend", "decrease", "remove":
		kind = "spend"
	default:
		writeError(w, http.StatusBadRequest, "mode must be earn or spend")
		return
	}

	refID := strings.TrimSpace(req.RefID)
	if refID == "" {
		generated, err := auth.GeneratePrefixedToken("ref_", 12)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to generate ref_id")
			return
		}
		refID = generated
	}

	summary, err := db.ClaimOrSpendRewardPoints(r.Context(), h.pool, user.ID, refID, kind, req.Points)
	if err != nil {
		switch {
		case errors.Is(err, db.ErrDuplicateRewardClaim), errors.Is(err, db.ErrInsufficientPoints):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusBadRequest, err.Error())
		}
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{"success": true, "ref_id": refID, "data": summary})
}

type adjustPointsRequest struct {
	Points int64  `json:"points"`
	Reason string `json:"reason"`
}

func (h *PointsHandler) Adjust(w http.ResponseWriter, r *http.Request) {
	actor, _ := middleware.UserFromContext(r.Context())
	targetID, errCode, errMsg := resolveTargetUserIDParam(r, h.pool, "tracker")
	if errCode != 0 {
		writeError(w, errCode, errMsg)
		return
	}
	var req adjustPointsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	if req.Points == 0 {
		writeError(w, http.StatusBadRequest, "points must be non-zero")
		return
	}

	summary, err := db.AdjustUserPoints(r.Context(), h.pool, targetID, actor.ID, req.Points, req.Reason)
	if err != nil {
		if errors.Is(err, db.ErrUserNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to adjust points")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "data": summary})
}

func (h *PointsHandler) Refresh(w http.ResponseWriter, r *http.Request) {
	targetID, errCode, errMsg := resolveTargetUserIDParam(r, h.pool, "tracker")
	if errCode != 0 {
		writeError(w, errCode, errMsg)
		return
	}
	summary, err := db.GetUserPoints(r.Context(), h.pool, targetID, true)
	if err != nil {
		if errors.Is(err, db.ErrUserNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to refresh points")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "data": summary})
}
