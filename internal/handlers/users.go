package handlers

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"commentum/internal/db"
	"commentum/internal/discord"
	"commentum/internal/middleware"
	"commentum/internal/notify"
	"commentum/internal/providers"

	"github.com/jackc/pgx/v5/pgxpool"
)

type UsersHandler struct {
	pool       *pgxpool.Pool
	settings   *db.SettingsStore
	notifier   *notify.Service
	discordSvc *discord.Service
}

func NewUsersHandler(pool *pgxpool.Pool, settings *db.SettingsStore, notifier *notify.Service, discordSvc *discord.Service) *UsersHandler {
	return &UsersHandler{pool: pool, settings: settings, notifier: notifier, discordSvc: discordSvc}
}

func (h *UsersHandler) SearchPublic(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if len(q) < 2 || len(q) > 50 {
		writeError(w, http.StatusBadRequest, "q must be between 2 and 50 characters")
		return
	}

	users, err := db.SearchUsersPublic(r.Context(), h.pool, q, 20)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to search users")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "users": users})
}

func (h *UsersHandler) ListAdmin(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	roleFilter := strings.ToLower(strings.TrimSpace(q.Get("role")))
	search := strings.TrimSpace(q.Get("q"))

	var bannedOnly, mutedOnly *bool
	if v := q.Get("banned"); v == "true" || v == "false" {
		b := v == "true"
		bannedOnly = &b
	}
	if v := q.Get("muted"); v == "true" || v == "false" {
		m := v == "true"
		mutedOnly = &m
	}

	page, limit := parsePagination(r, 30, 100)
	users, total, err := db.ListUsersAdmin(r.Context(), h.pool, roleFilter, search, bannedOnly, mutedOnly, page, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list users")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"users":   users,
		"total":   total,
		"page":    page,
		"limit":   limit,
	})
}

func resolveTargetUserIDParam(r *http.Request, pool *pgxpool.Pool, trackerParam string) (int64, int, string) {
	rawID := strings.TrimSpace(r.PathValue("id"))
	rawTracker := strings.TrimSpace(r.URL.Query().Get(trackerParam))
	if rawTracker != "" {
		uid, err := db.ResolveUserIDByTracker(r.Context(), pool, rawTracker, rawID)
		if err != nil {
			if errors.Is(err, providers.ErrUnsupportedProvider) {
				return 0, http.StatusBadRequest, err.Error()
			}
			if errors.Is(err, db.ErrUserNotFound) {
				return 0, http.StatusNotFound, err.Error()
			}
			return 0, http.StatusInternalServerError, "failed to resolve user"
		}
		return uid, 0, ""
	}
	targetID, err := parsePositiveID(rawID)
	if err != nil {
		return 0, http.StatusBadRequest, "invalid user id"
	}
	return targetID, 0, ""
}

func (h *UsersHandler) Profile(w http.ResponseWriter, r *http.Request) {
	targetID, errCode, errMsg := resolveTargetUserIDParam(r, h.pool, "tracker")
	if errCode != 0 {
		writeError(w, errCode, errMsg)
		return
	}

	target, err := db.GetUserProfile(r.Context(), h.pool, targetID)
	if err != nil {
		if errors.Is(err, db.ErrUserNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to load user")
		return
	}

	viewer, hasViewer := middleware.UserFromContext(r.Context())
	isSelfOrStaff := hasViewer && (viewer.ID == target.ID || db.IsStaffRole(viewer.Role))

	if isSelfOrStaff {
		writeJSON(w, http.StatusOK, map[string]any{"success": true, "user": target})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"user": map[string]any{
			"id":              target.ID,
			"username":        target.Username,
			"avatar_url":      target.AvatarURL,
			"banner_url":      target.BannerURL,
			"primary_tracker": target.PrimaryProvider,
			"is_mod":          target.IsMod,
			"is_admin":        target.IsAdmin,
			"is_super_admin":  target.IsSuperAdmin,
			"is_owner":        target.IsOwner,
			"is_app_owner":    target.IsAppOwner,
			"customizations":  target.Customizations,
			"linked_accounts": target.LinkedAccounts,
			"created_at":      target.CreatedAt,
		},
	})
}

func (h *UsersHandler) Comments(w http.ResponseWriter, r *http.Request) {
	targetID, errCode, errMsg := resolveTargetUserIDParam(r, h.pool, "id_tracker")
	if errCode != 0 {
		writeError(w, errCode, errMsg)
		return
	}

	viewer, hasViewer := middleware.UserFromContext(r.Context())
	includeDeleted := hasViewer && (viewer.ID == targetID || db.IsStaffRole(viewer.Role))
	q := r.URL.Query()
	tracker := strings.TrimSpace(q.Get("tracker"))
	search := strings.TrimSpace(q.Get("q"))
	if q.Get("include_deleted") == "false" {
		includeDeleted = false
	}
	page, limit := parsePagination(r, 20, 100)

	comments, total, err := db.GetUserCommentsFiltered(r.Context(), h.pool, targetID, includeDeleted, tracker, search, page, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load user comments")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":  true,
		"comments": comments,
		"total":    total,
		"page":     page,
		"limit":    limit,
	})
}

type durationReasonRequest struct {
	Reason        string `json:"reason"`
	DurationHours int    `json:"duration_hours"`
}

type banRequest struct {
	Reason            string      `json:"reason"`
	DurationHours     int         `json:"duration_hours"`
	DeleteAllComments db.BoolFlag `json:"delete_all_comments"`
}

type roleChangeRequest struct {
	Role   string `json:"role"`
	Reason string `json:"reason"`
}

func (h *UsersHandler) Warn(w http.ResponseWriter, r *http.Request) {
	actor, _ := middleware.UserFromContext(r.Context())
	targetID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid user id")
		return
	}
	var req reasonBody
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	if strings.TrimSpace(req.Reason) == "" {
		writeError(w, http.StatusBadRequest, "reason is required")
		return
	}

	res, err := db.WarnUser(r.Context(), h.pool, targetID, actor, req.Reason, h.settings.Get(r.Context()))
	if err != nil {
		handleUserModError(w, err)
		return
	}
	if h.notifier != nil {
		uid := actor.ID
		h.notifier.DispatchAsync(notify.Event{
			Type:         "user_warned",
			TargetUserID: targetID,
			ActorID:      &uid,
			ActorName:    actor.Username,
			Title:        "Warning Received",
			Body:         actor.Username + " issued a warning. Reason: " + strings.TrimSpace(req.Reason),
		})
	}
	if h.discordSvc != nil {
		h.discordSvc.DispatchAsync("user_warned", discord.Embed{
			Title:       "User Warned",
			Description: res.User.Username + " (#" + strconv.FormatInt(targetID, 10) + ") warned by " + actor.Username,
			Color:       0xFEE75C,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":        true,
		"user":           res.User,
		"warnings_count": res.WarningsCount,
		"auto_action":    res.AutoAction,
	})
}

func (h *UsersHandler) Unwarn(w http.ResponseWriter, r *http.Request) {
	actor, _ := middleware.UserFromContext(r.Context())
	targetID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid user id")
		return
	}
	var req reasonBody
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
			return
		}
	}

	updated, err := db.UnwarnUser(r.Context(), h.pool, targetID, actor, req.Reason)
	if err != nil {
		handleUserModError(w, err)
		return
	}
	if h.notifier != nil {
		uid := actor.ID
		h.notifier.DispatchAsync(notify.Event{
			Type:         "user_unwarned",
			TargetUserID: targetID,
			ActorID:      &uid,
			ActorName:    actor.Username,
			Title:        "Warning Removed",
			Body:         actor.Username + " removed a warning from your account.",
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "user": updated})
}

func (h *UsersHandler) Mute(w http.ResponseWriter, r *http.Request) {
	actor, _ := middleware.UserFromContext(r.Context())
	targetID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid user id")
		return
	}
	var req durationReasonRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	if req.DurationHours < 0 {
		writeError(w, http.StatusBadRequest, "duration_hours must be non-negative")
		return
	}
	if req.DurationHours == 0 {
		req.DurationHours = h.settings.Get(r.Context()).DefaultMuteHours
	}

	updated, err := db.MuteUser(r.Context(), h.pool, targetID, actor, req.DurationHours, req.Reason)
	if err != nil {
		handleUserModError(w, err)
		return
	}
	if h.notifier != nil {
		uid := actor.ID
		h.notifier.DispatchAsync(notify.Event{
			Type:         "user_muted",
			TargetUserID: targetID,
			ActorID:      &uid,
			ActorName:    actor.Username,
			Title:        "You Have Been Muted",
			Body:         actor.Username + " muted your account.",
		})
	}
	if h.discordSvc != nil {
		h.discordSvc.DispatchAsync("user_muted", discord.Embed{
			Title:       "User Muted",
			Description: updated.Username + " (#" + strconv.FormatInt(targetID, 10) + ") muted by " + actor.Username,
			Color:       0xE67E22,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "user": updated})
}

func (h *UsersHandler) Unmute(w http.ResponseWriter, r *http.Request) {
	actor, _ := middleware.UserFromContext(r.Context())
	targetID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid user id")
		return
	}
	var req reasonBody
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
			return
		}
	}

	updated, err := db.UnmuteUser(r.Context(), h.pool, targetID, actor, req.Reason)
	if err != nil {
		handleUserModError(w, err)
		return
	}
	if h.notifier != nil {
		uid := actor.ID
		h.notifier.DispatchAsync(notify.Event{
			Type:         "user_unmuted",
			TargetUserID: targetID,
			ActorID:      &uid,
			ActorName:    actor.Username,
			Title:        "Unmuted",
			Body:         actor.Username + " unmuted your account.",
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "user": updated})
}

func (h *UsersHandler) Ban(w http.ResponseWriter, r *http.Request) {
	actor, _ := middleware.UserFromContext(r.Context())
	targetID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid user id")
		return
	}
	var req banRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	if req.DurationHours < 0 {
		writeError(w, http.StatusBadRequest, "duration_hours must be non-negative")
		return
	}

	updated, err := db.BanUser(r.Context(), h.pool, targetID, actor, req.DurationHours, req.Reason, bool(req.DeleteAllComments))
	if err != nil {
		handleUserModError(w, err)
		return
	}
	if h.notifier != nil {
		uid := actor.ID
		h.notifier.DispatchAsync(notify.Event{
			Type:         "user_banned",
			TargetUserID: targetID,
			ActorID:      &uid,
			ActorName:    actor.Username,
			Title:        "Banned",
			Body:         actor.Username + " banned your account.",
		})
	}
	if h.discordSvc != nil {
		h.discordSvc.DispatchAsync("user_banned", discord.Embed{
			Title:       "User Banned",
			Description: updated.Username + " (#" + strconv.FormatInt(targetID, 10) + ") banned by " + actor.Username,
			Color:       0xED4245,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "user": updated})
}

func (h *UsersHandler) Unban(w http.ResponseWriter, r *http.Request) {
	actor, _ := middleware.UserFromContext(r.Context())
	targetID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid user id")
		return
	}
	var req reasonBody
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
			return
		}
	}

	updated, err := db.UnbanUser(r.Context(), h.pool, targetID, actor, req.Reason)
	if err != nil {
		handleUserModError(w, err)
		return
	}
	if h.notifier != nil {
		uid := actor.ID
		h.notifier.DispatchAsync(notify.Event{
			Type:         "user_unbanned",
			TargetUserID: targetID,
			ActorID:      &uid,
			ActorName:    actor.Username,
			Title:        "Unbanned",
			Body:         actor.Username + " unbanned your account.",
		})
	}
	if h.discordSvc != nil {
		h.discordSvc.DispatchAsync("user_unbanned", discord.Embed{
			Title:       "User Unbanned",
			Description: updated.Username + " (#" + strconv.FormatInt(targetID, 10) + ") unbanned by " + actor.Username,
			Color:       0x57F287,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "user": updated})
}

func (h *UsersHandler) ChangeRole(w http.ResponseWriter, r *http.Request) {
	actor, _ := middleware.UserFromContext(r.Context())
	targetID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid user id")
		return
	}
	var req roleChangeRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	updated, err := db.ChangeUserRole(r.Context(), h.pool, targetID, actor, strings.ToLower(strings.TrimSpace(req.Role)), req.Reason)
	if err != nil {
		handleUserModError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "user": updated})
}

func handleUserModError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, db.ErrUserNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, db.ErrInvalidRole):
		writeError(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, db.ErrRoleHierarchy):
		writeError(w, http.StatusForbidden, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, "user moderation action failed")
	}
}
