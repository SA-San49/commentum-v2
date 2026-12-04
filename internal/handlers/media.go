package handlers

import (
	"context"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"commentum/internal/dantotsu"
	"commentum/internal/db"
	"commentum/internal/mediamap"
	"commentum/internal/middleware"

	"github.com/jackc/pgx/v5/pgxpool"
)

type MediaHandler struct {
	pool     *pgxpool.Pool
	settings *db.SettingsStore
	dan      *dantotsu.Service
	mapper   *mediamap.Service
}

func NewMediaHandler(pool *pgxpool.Pool, settings *db.SettingsStore, dan *dantotsu.Service, mapper *mediamap.Service) *MediaHandler {
	return &MediaHandler{pool: pool, settings: settings, dan: dan, mapper: mapper}
}

// Resolve returns unified cross-tracker IDs (anilist, mal, simkl) for a media item.
func (h *MediaHandler) Resolve(w http.ResponseWriter, r *http.Request) {
	rawTracker := r.PathValue("tracker")
	if strings.TrimSpace(rawTracker) == "" {
		rawTracker = r.PathValue("provider")
	}
	provider, ok := db.NormalizeMediaProvider(rawTracker)
	if !ok {
		writeError(w, http.StatusBadRequest, db.ErrUnsupportedMediaProvider.Error())
		return
	}
	externalID := strings.TrimSpace(r.PathValue("media_id"))
	if externalID == "" {
		writeError(w, http.StatusBadRequest, "media_id is required")
		return
	}
	scope := strings.TrimSpace(r.URL.Query().Get("scope"))

	var canonicalID *int64
	mediaIDs := map[string]string{provider: externalID}
	if h.mapper != nil {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		id, resolvedIDs, _ := h.mapper.ResolveAndSync(ctx, provider, externalID, scope, false)
		cancel()
		if id != nil {
			canonicalID = id
		}
		if len(resolvedIDs) > 0 {
			mediaIDs = resolvedIDs
		}
	} else if id, err := db.FindMediaID(r.Context(), h.pool, provider, externalID, scope); err == nil && id > 0 {
		canonicalID = &id
		if ids, lerr := db.GetMediaExternalIDs(r.Context(), h.pool, id); lerr == nil && len(ids) > 0 {
			mediaIDs = ids
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":          true,
		"tracker":          provider,
		"external_id":      externalID,
		"canonical_id":     canonicalID,
		"anilist_media_id": mediaIDs["anilist"],
		"media_ids":        mediaIDs,
	})
}

// GetComments returns the nested comment thread for a media item across cross-mapped providers.
func (h *MediaHandler) GetComments(w http.ResponseWriter, r *http.Request) {
	rawTracker := r.PathValue("tracker")
	if strings.TrimSpace(rawTracker) == "" {
		rawTracker = r.PathValue("provider")
	}
	provider, ok := db.NormalizeMediaProvider(rawTracker)
	if !ok {
		writeError(w, http.StatusBadRequest, db.ErrUnsupportedMediaProvider.Error())
		return
	}

	externalID := strings.TrimSpace(r.PathValue("media_id"))
	if externalID == "" {
		writeError(w, http.StatusBadRequest, "media_id is required")
		return
	}

	q := r.URL.Query()
	scope := strings.TrimSpace(q.Get("scope"))
	sort := strings.ToLower(strings.TrimSpace(q.Get("sort")))
	if sort == "" {
		sort = "newest"
	}
	switch sort {
	case "newest", "oldest", "highest_rated", "lowest_rated", "controversial", "top":
	default:
		writeError(w, http.StatusBadRequest, "invalid sort (expected newest, oldest, highest_rated, lowest_rated, or controversial)")
		return
	}

	merge := q.Get("merge") != "false"
	label := strings.TrimSpace(q.Get("label"))

	var tagFilter *int
	if rawTag := strings.TrimSpace(q.Get("tag")); rawTag != "" {
		n, err := strconv.Atoi(rawTag)
		if err != nil || n < 0 {
			writeError(w, http.StatusBadRequest, "tag must be a non-negative integer")
			return
		}
		tagFilter = &n
	}

	page, limit, paginate := 1, 20, false
	if rawPage, rawLimit := q.Get("page"), q.Get("limit"); rawPage != "" || rawLimit != "" {
		paginate = true
		if rawPage != "" {
			p, err := strconv.Atoi(rawPage)
			if err != nil || p < 1 {
				writeError(w, http.StatusBadRequest, "page must be a positive integer")
				return
			}
			page = p
		}
		if rawLimit != "" {
			l, err := strconv.Atoi(rawLimit)
			if err != nil || l < 1 || l > 100 {
				writeError(w, http.StatusBadRequest, "limit must be between 1 and 100")
				return
			}
			limit = l
		}
	}

	var viewerID *int64
	if user, ok := middleware.UserFromContext(r.Context()); ok {
		viewerID = &user.ID
	}

	if merge && h.mapper != nil {
		mapCtx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		_, _, _ = h.mapper.ResolveAndSync(mapCtx, provider, externalID, scope, false)
		cancel()
	}

	cfg := h.settings.Get(r.Context())
	queryParams := db.MediaCommentsQuery{
		Provider:           provider,
		ExternalID:         externalID,
		Scope:              scope,
		Sort:               sort,
		Page:               page,
		Limit:              limit,
		Paginate:           paginate,
		Merge:              merge,
		Tag:                tagFilter,
		Label:              label,
		ViewerID:           viewerID,
		DecorationsEnabled: cfg.DecorationsEnabled,
	}
	res, err := db.GetMediaComments(r.Context(), h.pool, queryParams)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load comments")
		return
	}

	if h.dan != nil && h.dan.Enabled() {
		var syncMediaID int64
		if res.MediaID != nil {
			syncMediaID = *res.MediaID
		} else if provider == "anilist" {
			if id, merr := db.ResolveOrCreateMedia(r.Context(), h.pool, provider, externalID, scope); merr == nil {
				syncMediaID = id
			}
		}

		if syncMediaID > 0 {
			if res.TotalCount == 0 {
				syncCtx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
				h.dan.SyncMedia(syncCtx, syncMediaID, page)
				cancel()
				if refreshed, rerr := db.GetMediaComments(r.Context(), h.pool, queryParams); rerr == nil {
					res = refreshed
				}
			} else {
				go func(mid int64, p int) {
					syncCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
					defer cancel()
					h.dan.SyncMedia(syncCtx, mid, p)
				}(syncMediaID, page)
			}
		}
	}

	totalPages := 1
	if paginate && limit > 0 {
		totalPages = int(math.Max(1, math.Ceil(float64(res.TotalRoots)/float64(limit))))
	}

	mediaIDs := res.MediaIDs
	if len(mediaIDs) == 0 {
		mediaIDs = map[string]string{provider: externalID}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":             true,
		"media_ids":           mediaIDs,
		"merged":              res.Merged,
		"decorations_enabled": db.BoolFlag(cfg.DecorationsEnabled),
		"comments":            res.Comments,
		"stats": map[string]any{
			"comment_count":   res.TotalCount,
			"total_roots":     res.TotalRoots,
			"total_upvotes":   res.TotalUp,
			"total_downvotes": res.TotalDown,
			"net_score":       res.TotalUp - res.TotalDown,
		},
		"pagination": map[string]any{
			"page":        page,
			"limit":       limit,
			"paginated":   db.BoolFlag(paginate),
			"total_roots": res.TotalRoots,
			"total_pages": totalPages,
		},
	})
}
