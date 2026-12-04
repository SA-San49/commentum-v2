package handlers

import (
	"encoding/json"
	"net/http"
	"strings"

	"commentum/internal/db"
	"commentum/internal/middleware"
	"commentum/internal/notify"

	"github.com/jackc/pgx/v5/pgxpool"
)

type NotificationsHandler struct {
	pool *pgxpool.Pool
}

func NewNotificationsHandler(pool *pgxpool.Pool) *NotificationsHandler {
	return &NotificationsHandler{pool: pool}
}

func (h *NotificationsHandler) Types(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"types":   notify.AllTypes,
	})
}

func (h *NotificationsHandler) Unread(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	total, byType, err := db.GetUnreadCountsByType(r.Context(), h.pool, user.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load unread counts")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":      true,
		"unread_count": total,
		"by_type":      byType,
	})
}

func (h *NotificationsHandler) List(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	q := r.URL.Query()
	types := parseTypeFilter(q.Get("type"))
	for _, t := range types {
		if !notify.IsValidType(t) {
			writeError(w, http.StatusBadRequest, "unknown notification type: "+t)
			return
		}
	}

	var unreadOnly *bool
	if v := strings.ToLower(strings.TrimSpace(q.Get("unread"))); v == "true" || v == "false" {
		b := v == "true"
		unreadOnly = &b
	}

	page, limit := parsePagination(r, 30, 100)
	items, total, unreadTotal, unreadByType, err := db.ListNotifications(r.Context(), h.pool, user.ID, types, unreadOnly, page, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load notifications")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":        true,
		"notifications":  items,
		"total":          total,
		"unread_count":   unreadTotal,
		"unread_by_type": unreadByType,
		"available_types": notify.AllTypes,
		"page":           page,
		"limit":          limit,
	})
}

func (h *NotificationsHandler) MarkRead(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	id, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid notification id")
		return
	}

	marked, err := db.MarkNotificationRead(r.Context(), h.pool, user.ID, id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to mark notification read")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "marked": marked})
}

func (h *NotificationsHandler) MarkAllRead(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	types := parseTypeFilter(r.URL.Query().Get("type"))
	for _, t := range types {
		if !notify.IsValidType(t) {
			writeError(w, http.StatusBadRequest, "unknown notification type: "+t)
			return
		}
	}

	count, err := db.MarkAllNotificationsRead(r.Context(), h.pool, user.ID, types)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to mark notifications read")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "marked_count": count})
}

func (h *NotificationsHandler) GetPreferences(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	prefs, err := db.GetNotificationPreferences(r.Context(), h.pool, user.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load preferences")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "preferences": prefs})
}

type updatePrefsRequest struct {
	NotifyOnReply         *db.BoolFlag `json:"notify_on_reply"`
	NotifyOnVote          *db.BoolFlag `json:"notify_on_vote"`
	NotifyOnMention       *db.BoolFlag `json:"notify_on_mention"`
	NotifyOnAnnouncement  *db.BoolFlag `json:"notify_on_announcement"`
	NotifyOnRecentComment *db.BoolFlag `json:"notify_on_recent_comment"`
	NotifyOnCommentDelete *db.BoolFlag `json:"notify_on_comment_delete"`
	NotifyOnModAction     *db.BoolFlag `json:"notify_on_mod_action"`
}

func (h *NotificationsHandler) UpdatePreferences(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var req updatePrefsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	cur, err := db.GetNotificationPreferences(r.Context(), h.pool, user.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load current preferences")
		return
	}
	if req.NotifyOnReply != nil {
		cur.NotifyOnReply = *req.NotifyOnReply
	}
	if req.NotifyOnVote != nil {
		cur.NotifyOnVote = *req.NotifyOnVote
	}
	if req.NotifyOnMention != nil {
		cur.NotifyOnMention = *req.NotifyOnMention
	}
	if req.NotifyOnAnnouncement != nil {
		cur.NotifyOnAnnouncement = *req.NotifyOnAnnouncement
	}
	if req.NotifyOnRecentComment != nil {
		cur.NotifyOnRecentComment = *req.NotifyOnRecentComment
	}
	if req.NotifyOnCommentDelete != nil {
		cur.NotifyOnCommentDelete = *req.NotifyOnCommentDelete
	}
	if req.NotifyOnModAction != nil {
		cur.NotifyOnModAction = *req.NotifyOnModAction
	}

	updated, err := db.UpdateNotificationPreferences(r.Context(), h.pool, user.ID, cur)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update preferences")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "preferences": updated})
}

type registerDeviceRequest struct {
	FCMToken   string          `json:"fcm_token"`
	Platform   string          `json:"platform"`
	AppVersion string          `json:"app_version"`
	DeviceInfo json.RawMessage `json:"device_info"`
}

type unregisterDeviceRequest struct {
	FCMToken string `json:"fcm_token"`
}

func (h *NotificationsHandler) RegisterDevice(w http.ResponseWriter, r *http.Request) {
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
	var req registerDeviceRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	req.FCMToken = strings.TrimSpace(req.FCMToken)
	if req.FCMToken == "" {
		writeError(w, http.StatusBadRequest, "fcm_token is required")
		return
	}

	if err := db.RegisterFCMToken(r.Context(), h.pool, user.ID, client.ID, req.FCMToken, strings.TrimSpace(req.Platform), strings.TrimSpace(req.AppVersion), req.DeviceInfo); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to register device token")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "message": "device registered"})
}

func (h *NotificationsHandler) UnregisterDevice(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var req unregisterDeviceRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	req.FCMToken = strings.TrimSpace(req.FCMToken)
	if req.FCMToken == "" {
		writeError(w, http.StatusBadRequest, "fcm_token is required")
		return
	}

	if err := db.UnregisterFCMToken(r.Context(), h.pool, user.ID, req.FCMToken); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to unregister device token")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "message": "device unregistered"})
}

func (h *NotificationsHandler) ListDevices(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	devices, err := db.ListUserFCMTokens(r.Context(), h.pool, user.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load devices")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "devices": devices})
}

func parseTypeFilter(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if clean := strings.TrimSpace(p); clean != "" {
			out = append(out, clean)
		}
	}
	return out
}
