package handlers

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"commentum/internal/db"
	"commentum/internal/discord"
	"commentum/internal/middleware"
	"commentum/internal/notify"

	"github.com/jackc/pgx/v5/pgxpool"
)

type AnnouncementsHandler struct {
	pool       *pgxpool.Pool
	notifier   *notify.Service
	discordSvc *discord.Service
}

func NewAnnouncementsHandler(pool *pgxpool.Pool, notifier *notify.Service, discordSvc *discord.Service) *AnnouncementsHandler {
	return &AnnouncementsHandler{pool: pool, notifier: notifier, discordSvc: discordSvc}
}

func (h *AnnouncementsHandler) List(w http.ResponseWriter, r *http.Request) {
	client, ok := middleware.ClientFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "missing client context")
		return
	}

	q := r.URL.Query()
	status := strings.ToLower(strings.TrimSpace(q.Get("status")))
	if status == "" {
		status = "published"
	}
	viewer, hasViewer := middleware.UserFromContext(r.Context())
	if status != "published" && (!hasViewer || !canManageClientAnnouncements(viewer, client)) {
		status = "published"
	}

	category := strings.TrimSpace(q.Get("category"))
	includeRead := q.Get("include_read") != "false"
	page, limit := parsePagination(r, 20, 50)

	var viewerID *int64
	if hasViewer {
		viewerID = &viewer.ID
	}

	items, total, unread, err := db.ListAnnouncements(r.Context(), h.pool, client.ID, status, category, viewerID, includeRead, page, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load announcements")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":       true,
		"announcements": items,
		"unread_count":  unread,
		"total":         total,
		"page":          page,
		"limit":         limit,
	})
}

func (h *AnnouncementsHandler) UnreadCount(w http.ResponseWriter, r *http.Request) {
	client, ok := middleware.ClientFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "missing client context")
		return
	}
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	unread, err := db.GetAnnouncementUnreadCount(r.Context(), h.pool, client.ID, user.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to count unread announcements")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "unread_count": unread})
}

func (h *AnnouncementsHandler) Get(w http.ResponseWriter, r *http.Request) {
	id, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid announcement id")
		return
	}
	var viewerID *int64
	if u, ok := middleware.UserFromContext(r.Context()); ok {
		viewerID = &u.ID
	}

	ann, err := db.GetAnnouncementByID(r.Context(), h.pool, id, viewerID, true)
	if err != nil {
		if errors.Is(err, db.ErrAnnouncementNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to load announcement")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "announcement": ann})
}

func (h *AnnouncementsHandler) MarkViewed(w http.ResponseWriter, r *http.Request) {
	id, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid announcement id")
		return
	}
	var clientID int64
	if c, ok := middleware.ClientFromContext(r.Context()); ok {
		clientID = c.ID
	}
	var uid *int64
	if u, ok := middleware.UserFromContext(r.Context()); ok {
		uid = &u.ID
	}

	if err := db.RecordAnnouncementView(r.Context(), h.pool, id, uid, clientID); err != nil {
		if errors.Is(err, db.ErrAnnouncementNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to record view")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true})
}

func (h *AnnouncementsHandler) MarkRead(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	id, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid announcement id")
		return
	}
	if err := db.MarkAnnouncementRead(r.Context(), h.pool, id, user.ID); err != nil {
		if errors.Is(err, db.ErrAnnouncementNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to mark announcement read")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true})
}

type createAnnouncementRequest struct {
	Global           db.BoolFlag `json:"global"`
	Title            string      `json:"title"`
	ShortDescription string      `json:"short_description"`
	FullContent      string      `json:"full_content"`
	Category         string      `json:"category"`
	Priority         int         `json:"priority"`
	TargetRoles      []string    `json:"target_roles"`
	Pinned           db.BoolFlag `json:"pinned"`
	Featured         db.BoolFlag `json:"featured"`
	Publish          db.BoolFlag `json:"publish"`
	ExpiresAt        *time.Time  `json:"expires_at"`
}

func (h *AnnouncementsHandler) Create(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	client, ok := middleware.ClientFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "missing client context")
		return
	}
	if !canManageClientAnnouncements(user, client) {
		writeError(w, http.StatusForbidden, "insufficient permissions")
		return
	}

	var req createAnnouncementRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	req.Title = strings.TrimSpace(req.Title)
	req.ShortDescription = strings.TrimSpace(req.ShortDescription)
	if len(req.Title) == 0 || len(req.Title) > 200 || len(req.ShortDescription) == 0 || len(req.ShortDescription) > 500 || strings.TrimSpace(req.FullContent) == "" {
		writeError(w, http.StatusBadRequest, "title (1-200), short_description (1-500), and full_content are required")
		return
	}

	var targetClientID *int64
	if req.Global {
		if db.RoleRank(user.Role) < db.RoleRank("super_admin") {
			writeError(w, http.StatusForbidden, "super_admin role required for global announcements")
			return
		}
	} else {
		cid := client.ID
		targetClientID = &cid
	}

	ann, err := db.CreateAnnouncement(r.Context(), h.pool, db.CreateAnnouncementParams{
		ClientID:         targetClientID,
		AuthorID:         user.ID,
		Title:            req.Title,
		ShortDescription: req.ShortDescription,
		FullContent:      req.FullContent,
		Category:         strings.TrimSpace(req.Category),
		Priority:         req.Priority,
		TargetRoles:      req.TargetRoles,
		Pinned:           req.Pinned,
		Featured:         req.Featured,
		Publish:          bool(req.Publish),
		ExpiresAt:        req.ExpiresAt,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create announcement")
		return
	}

	if ann.Status == "published" {
		h.broadcastAnnouncement(user.ID, user.Username, ann)
	}

	writeJSON(w, http.StatusCreated, map[string]any{"success": true, "announcement": ann})
}

type updateAnnouncementRequest struct {
	Title            *string    `json:"title"`
	ShortDescription *string    `json:"short_description"`
	FullContent      *string    `json:"full_content"`
	Category         *string    `json:"category"`
	Priority         *int       `json:"priority"`
	TargetRoles      []string   `json:"target_roles"`
	Pinned           *db.BoolFlag `json:"pinned"`
	Featured         *db.BoolFlag `json:"featured"`
	ExpiresAt        *time.Time `json:"expires_at"`
}

func (h *AnnouncementsHandler) Update(w http.ResponseWriter, r *http.Request) {
	user, _ := middleware.UserFromContext(r.Context())
	client, _ := middleware.ClientFromContext(r.Context())
	id, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid announcement id")
		return
	}
	existing, err := db.GetAnnouncementByID(r.Context(), h.pool, id, nil, false)
	if err != nil {
		if errors.Is(err, db.ErrAnnouncementNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to fetch announcement")
		return
	}
	if !canEditAnnouncement(user, client, existing) {
		writeError(w, http.StatusForbidden, "insufficient permissions")
		return
	}

	var req updateAnnouncementRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	updated, err := db.UpdateAnnouncement(r.Context(), h.pool, id, db.UpdateAnnouncementParams{
		Title:            req.Title,
		ShortDescription: req.ShortDescription,
		FullContent:      req.FullContent,
		Category:         req.Category,
		Priority:         req.Priority,
		TargetRoles:      req.TargetRoles,
		Pinned:           req.Pinned,
		Featured:         req.Featured,
		ExpiresAt:        req.ExpiresAt,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update announcement")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "announcement": updated})
}

func (h *AnnouncementsHandler) Publish(w http.ResponseWriter, r *http.Request) {
	h.changeStatus(w, r, "published")
}

func (h *AnnouncementsHandler) Archive(w http.ResponseWriter, r *http.Request) {
	h.changeStatus(w, r, "archived")
}

func (h *AnnouncementsHandler) changeStatus(w http.ResponseWriter, r *http.Request, status string) {
	user, _ := middleware.UserFromContext(r.Context())
	client, _ := middleware.ClientFromContext(r.Context())
	id, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid announcement id")
		return
	}
	existing, err := db.GetAnnouncementByID(r.Context(), h.pool, id, nil, false)
	if err != nil {
		if errors.Is(err, db.ErrAnnouncementNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to load announcement")
		return
	}
	if !canEditAnnouncement(user, client, existing) {
		writeError(w, http.StatusForbidden, "insufficient permissions")
		return
	}

	updated, err := db.SetAnnouncementStatus(r.Context(), h.pool, id, status)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update announcement status")
		return
	}
	if status == "published" && existing.Status != "published" {
		h.broadcastAnnouncement(user.ID, user.Username, updated)
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "announcement": updated})
}

func (h *AnnouncementsHandler) Delete(w http.ResponseWriter, r *http.Request) {
	user, _ := middleware.UserFromContext(r.Context())
	client, _ := middleware.ClientFromContext(r.Context())
	id, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid announcement id")
		return
	}
	existing, err := db.GetAnnouncementByID(r.Context(), h.pool, id, nil, false)
	if err != nil {
		if errors.Is(err, db.ErrAnnouncementNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to load announcement")
		return
	}
	if !canEditAnnouncement(user, client, existing) {
		writeError(w, http.StatusForbidden, "insufficient permissions")
		return
	}

	if err := db.DeleteAnnouncement(r.Context(), h.pool, id); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to delete announcement")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true})
}

func (h *AnnouncementsHandler) Analytics(w http.ResponseWriter, r *http.Request) {
	user, _ := middleware.UserFromContext(r.Context())
	client, _ := middleware.ClientFromContext(r.Context())
	id, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid announcement id")
		return
	}
	existing, err := db.GetAnnouncementByID(r.Context(), h.pool, id, nil, false)
	if err != nil {
		if errors.Is(err, db.ErrAnnouncementNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to load announcement")
		return
	}
	if !canEditAnnouncement(user, client, existing) {
		writeError(w, http.StatusForbidden, "insufficient permissions")
		return
	}

	stats, err := db.GetAnnouncementAnalytics(r.Context(), h.pool, id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load analytics")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "analytics": stats})
}

func (h *AnnouncementsHandler) broadcastAnnouncement(actorID int64, actorName string, ann *db.Announcement) {
	if h.discordSvc != nil {
		var cid int64
		if ann.ClientID != nil {
			cid = *ann.ClientID
		}
		h.discordSvc.DispatchClientAsync("announcement_published", cid, discord.Embed{
			Title:       ann.Title,
			Description: ann.ShortDescription,
			Color:       0x5865F2,
		})
	}
	if h.notifier == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		userIDs, err := db.ListAnnouncementTargetUserIDs(ctx, h.pool, ann.ClientID)
		if err != nil {
			return
		}
		for _, tid := range userIDs {
			_ = h.notifier.Dispatch(ctx, notify.Event{
				Type:         "announcement_published",
				TargetUserID: tid,
				ClientID:     ann.ClientID,
				ActorID:      &actorID,
				ActorName:    actorName,
				Title:        ann.Title,
				Body:         ann.ShortDescription,
				Metadata:     map[string]any{"announcement_id": ann.ID, "category": ann.Category},
			})
		}
	}()
}

func canManageClientAnnouncements(user *db.UserProfile, client *db.Client) bool {
	if user == nil {
		return false
	}
	if db.RoleRank(user.Role) >= db.RoleRank("super_admin") {
		return true
	}
	return client != nil && user.ID == client.OwnerUserID
}

func canEditAnnouncement(user *db.UserProfile, client *db.Client, ann *db.Announcement) bool {
	if user == nil {
		return false
	}
	if db.RoleRank(user.Role) >= db.RoleRank("super_admin") {
		return true
	}
	if ann.ClientID == nil {
		return false
	}
	return client != nil && *ann.ClientID == client.ID && user.ID == client.OwnerUserID
}
