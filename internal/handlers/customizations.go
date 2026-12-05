package handlers

import (
	"errors"
	"net/http"
	"strings"

	"commentum/internal/db"
	"commentum/internal/middleware"

	"github.com/jackc/pgx/v5/pgxpool"
)

type CustomizationsHandler struct {
	pool     *pgxpool.Pool
	settings *db.SettingsStore
}

func NewCustomizationsHandler(pool *pgxpool.Pool, settings *db.SettingsStore) *CustomizationsHandler {
	return &CustomizationsHandler{pool: pool, settings: settings}
}

func (h *CustomizationsHandler) Catalog(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	itemType := strings.TrimSpace(q.Get("type"))
	category := strings.TrimSpace(q.Get("category"))
	search := strings.TrimSpace(q.Get("search"))
	page, limit := parsePagination(r, 100, 2000)

	items, total, err := db.ListCustomizationsCatalog(r.Context(), h.pool, itemType, category, search, page, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load customizations catalog")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"items":   items,
		"total":   total,
		"page":    page,
		"limit":   limit,
	})
}

type updateCustomizationsRequest struct {
	AvatarDecoration *string `json:"avatar_decoration"`
	BannerTheme      *string `json:"banner_theme"`
	NameplateTheme   *string `json:"nameplate_theme"`
	ProfileEffectURL *string `json:"profile_effect_url"`
}

func (h *CustomizationsHandler) UpdateMine(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned accounts cannot modify customizations")
		return
	}

	var req updateCustomizationsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	cfg := h.settings.Get(r.Context())
	if req.AvatarDecoration != nil && !cfg.DecorationsEnabled {
		writeError(w, http.StatusBadRequest, "avatar decorations are currently disabled")
		return
	}

	updated, err := db.UpdateUserCustomizations(r.Context(), h.pool, user.ID, db.UpdateCustomizationsParams{
		AvatarDecoration: req.AvatarDecoration,
		BannerTheme:      req.BannerTheme,
		NameplateTheme:   req.NameplateTheme,
		ProfileEffectURL: req.ProfileEffectURL,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update customizations")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "customizations": updated})
}

func (h *CustomizationsHandler) Unlock(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned accounts cannot modify customizations")
		return
	}
	if rejectIfRestricted(w, user) {
		return
	}

	itemID := strings.TrimSpace(r.PathValue("id"))
	if itemID == "" {
		writeError(w, http.StatusBadRequest, "customization id is required")
		return
	}

	res, err := db.UnlockCustomization(r.Context(), h.pool, user, itemID)
	if err != nil {
		switch {
		case errors.Is(err, db.ErrCustomizationNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, db.ErrAlreadyUnlocked), errors.Is(err, db.ErrInsufficientPoints):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to unlock customization")
		}
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{"success": true, "unlock": res})
}

type batchUserIDsRequest struct {
	UserIDs []int64 `json:"user_ids"`
}

func (h *CustomizationsHandler) Batch(w http.ResponseWriter, r *http.Request) {
	var req batchUserIDsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	if len(req.UserIDs) == 0 || len(req.UserIDs) > 100 {
		writeError(w, http.StatusBadRequest, "user_ids must contain between 1 and 100 IDs")
		return
	}

	cfg := h.settings.Get(r.Context())
	users, err := db.GetBatchUserCustomizations(r.Context(), h.pool, req.UserIDs, cfg.DecorationsEnabled)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load batch customizations")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "users": users})
}
