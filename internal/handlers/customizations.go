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

func parseCatalogFilters(r *http.Request) (string, string, string, int, int) {
	q := r.URL.Query()
	itemType := strings.TrimSpace(q.Get("type"))
	category := strings.TrimSpace(q.Get("category"))
	search := strings.TrimSpace(q.Get("search"))
	page, limit := parsePagination(r, 100, 2000)
	return itemType, category, search, page, limit
}

func (h *CustomizationsHandler) Catalog(w http.ResponseWriter, r *http.Request) {
	itemType, category, search, page, limit := parseCatalogFilters(r)

	items, total, err := db.ListCustomizationsCatalog(r.Context(), h.pool, itemType, category, search, page, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load customizations catalog")
		return
	}
	resp := map[string]any{
		"success": true,
		"items":   items,
		"total":   total,
		"page":    page,
		"limit":   limit,
	}
	if user, ok := middleware.UserFromContext(r.Context()); ok {
		if lib, lerr := db.GetUserCustomizationLibrary(r.Context(), h.pool, user.ID); lerr == nil {
			resp["unlocked_ids"] = lib.UnlockedIDs
			resp["watchlist_ids"] = lib.WatchlistIDs
			resp["owned_counts_by_type"] = lib.OwnedCountsByType
			resp["watchlist_counts_by_type"] = lib.WatchlistCountsByType
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

func (h *CustomizationsHandler) Library(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	lib, err := db.GetUserCustomizationLibrary(r.Context(), h.pool, user.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load customization library")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":                  true,
		"customizations":           user.Customizations,
		"unlocked_ids":             lib.UnlockedIDs,
		"watchlist_ids":            lib.WatchlistIDs,
		"owned_counts_by_type":     lib.OwnedCountsByType,
		"watchlist_counts_by_type": lib.WatchlistCountsByType,
	})
}

func (h *CustomizationsHandler) Owned(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	itemType, category, search, page, limit := parseCatalogFilters(r)
	res, err := db.ListUserOwnedCustomizations(r.Context(), h.pool, user, itemType, category, search, page, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load owned customizations")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":        true,
		"items":          res.Items,
		"total":          res.Total,
		"page":           page,
		"limit":          limit,
		"ids":            res.IDs,
		"counts_by_type": res.CountsByType,
	})
}

func (h *CustomizationsHandler) Watchlist(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	itemType, category, search, page, limit := parseCatalogFilters(r)
	res, err := db.ListUserWatchlistCustomizations(r.Context(), h.pool, user, itemType, category, search, page, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load customization watchlist")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":        true,
		"items":          res.Items,
		"total":          res.Total,
		"page":           page,
		"limit":          limit,
		"ids":            res.IDs,
		"counts_by_type": res.CountsByType,
	})
}

func (h *CustomizationsHandler) AddWatchlist(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned accounts cannot modify customizations")
		return
	}
	itemID := strings.TrimSpace(r.PathValue("id"))
	if itemID == "" {
		writeError(w, http.StatusBadRequest, "customization id is required")
		return
	}
	it, err := db.AddCustomizationToWatchlist(r.Context(), h.pool, user.ID, itemID)
	if err != nil {
		switch {
		case errors.Is(err, db.ErrCustomizationNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, db.ErrAlreadyUnlocked):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to save customization to watchlist")
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":          true,
		"customization_id": it.ID,
		"type":             it.Type,
		"watchlisted":      true,
		"item":             it,
	})
}

func (h *CustomizationsHandler) RemoveWatchlist(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned accounts cannot modify customizations")
		return
	}
	itemID := strings.TrimSpace(r.PathValue("id"))
	if itemID == "" {
		writeError(w, http.StatusBadRequest, "customization id is required")
		return
	}
	if err := db.RemoveCustomizationFromWatchlist(r.Context(), h.pool, user.ID, itemID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to remove customization from watchlist")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":          true,
		"customization_id": itemID,
		"watchlisted":      false,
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
	UserIDs     []int64  `json:"user_ids"`
	Tracker     string   `json:"tracker"`
	ExternalIDs []string `json:"external_ids"`
}

func (h *CustomizationsHandler) Batch(w http.ResponseWriter, r *http.Request) {
	var req batchUserIDsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	cfg := h.settings.Get(r.Context())

	if strings.TrimSpace(req.Tracker) != "" && len(req.ExternalIDs) > 0 {
		if len(req.ExternalIDs) > 100 {
			writeError(w, http.StatusBadRequest, "external_ids must contain at most 100 IDs")
			return
		}
		extMap, err := db.ResolveBatchUserIDsByTracker(r.Context(), h.pool, req.Tracker, req.ExternalIDs)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		uids := make([]int64, 0, len(extMap))
		for _, uid := range extMap {
			uids = append(uids, uid)
		}
		byUnified := map[int64]db.BatchUserCustomization{}
		if len(uids) > 0 {
			byUnified, err = db.GetBatchUserCustomizations(r.Context(), h.pool, uids, cfg.DecorationsEnabled)
			if err != nil {
				writeError(w, http.StatusInternalServerError, "failed to load batch customizations")
				return
			}
		}
		byExternal := make(map[string]db.BatchUserCustomization, len(extMap))
		for extID, uid := range extMap {
			if entry, ok := byUnified[uid]; ok {
				byExternal[extID] = entry
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"success": true, "users": byExternal})
		return
	}

	if len(req.UserIDs) == 0 || len(req.UserIDs) > 100 {
		writeError(w, http.StatusBadRequest, "user_ids must contain between 1 and 100 IDs")
		return
	}

	users, err := db.GetBatchUserCustomizations(r.Context(), h.pool, req.UserIDs, cfg.DecorationsEnabled)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load batch customizations")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "users": users})
}
