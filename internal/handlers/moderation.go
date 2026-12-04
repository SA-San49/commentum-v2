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

	"github.com/jackc/pgx/v5/pgxpool"
)

type ModerationHandler struct {
	pool       *pgxpool.Pool
	settings   *db.SettingsStore
	notifier   *notify.Service
	discordSvc *discord.Service
}

func NewModerationHandler(pool *pgxpool.Pool, settings *db.SettingsStore, notifier *notify.Service, discordSvc *discord.Service) *ModerationHandler {
	return &ModerationHandler{pool: pool, settings: settings, notifier: notifier, discordSvc: discordSvc}
}

type reasonBody struct {
	Reason string `json:"reason"`
}

func (h *ModerationHandler) Pin(w http.ResponseWriter, r *http.Request)   { h.setPinned(w, r, true) }
func (h *ModerationHandler) Unpin(w http.ResponseWriter, r *http.Request) { h.setPinned(w, r, false) }
func (h *ModerationHandler) Lock(w http.ResponseWriter, r *http.Request)  { h.setLocked(w, r, true) }
func (h *ModerationHandler) Unlock(w http.ResponseWriter, r *http.Request) {
	h.setLocked(w, r, false)
}

func (h *ModerationHandler) setPinned(w http.ResponseWriter, r *http.Request, pinned bool) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	commentID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid comment id")
		return
	}
	var req reasonBody
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
			return
		}
	}

	updated, err := db.SetCommentPinned(r.Context(), h.pool, commentID, user.ID, pinned, req.Reason)
	if err != nil {
		handleCommentModError(w, err)
		return
	}
	if h.notifier != nil && updated.AuthorUserID() != user.ID {
		uid := user.ID
		cid := updated.ID
		mid := updated.MediaID
		evType, title, verb := "comment_pinned", "Comment Pinned", "pinned"
		if !pinned {
			evType, title, verb = "comment_unpinned", "Comment Unpinned", "unpinned"
		}
		h.notifier.DispatchAsync(notify.Event{
			Type:         evType,
			TargetUserID: updated.AuthorUserID(),
			ActorID:      &uid,
			ActorName:    user.Username,
			CommentID:    &cid,
			MediaID:      &mid,
			Title:        title,
			Body:         user.Username + " " + verb + " your comment.",
		})
	}
	if h.discordSvc != nil {
		ev := "comment_pinned"
		if !pinned {
			ev = "comment_unpinned"
		}
		h.discordSvc.DispatchClientAsync(ev, updated.ClientID, discord.Embed{
			Title:       ev,
			Description: "Comment #" + strconv.FormatInt(updated.ID, 10) + " updated by " + user.Username,
			Color:       0x5865F2,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "comment": updated})
}

func (h *ModerationHandler) setLocked(w http.ResponseWriter, r *http.Request, locked bool) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	commentID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid comment id")
		return
	}
	var req reasonBody
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
			return
		}
	}

	updated, err := db.SetCommentLocked(r.Context(), h.pool, commentID, user.ID, locked, req.Reason)
	if err != nil {
		handleCommentModError(w, err)
		return
	}
	if h.notifier != nil && updated.AuthorUserID() != user.ID {
		uid := user.ID
		cid := updated.ID
		mid := updated.MediaID
		evType, title, verb := "comment_locked", "Thread Locked", "locked"
		if !locked {
			evType, title, verb = "comment_unlocked", "Thread Unlocked", "unlocked"
		}
		h.notifier.DispatchAsync(notify.Event{
			Type:         evType,
			TargetUserID: updated.AuthorUserID(),
			ActorID:      &uid,
			ActorName:    user.Username,
			CommentID:    &cid,
			MediaID:      &mid,
			Title:        title,
			Body:         user.Username + " " + verb + " your comment thread.",
		})
	}
	if h.discordSvc != nil {
		ev := "comment_locked"
		if !locked {
			ev = "comment_unlocked"
		}
		h.discordSvc.DispatchClientAsync(ev, updated.ClientID, discord.Embed{
			Title:       ev,
			Description: "Comment #" + strconv.FormatInt(updated.ID, 10) + " updated by " + user.Username,
			Color:       0x5865F2,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "comment": updated})
}

func (h *ModerationHandler) Logs(w http.ResponseWriter, r *http.Request) {
	var targetUserID *int64
	if raw := r.URL.Query().Get("user_id"); raw != "" {
		id, err := parsePositiveID(raw)
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid user_id filter")
			return
		}
		targetUserID = &id
	}
	page, limit := parsePagination(r, 30, 100)
	logs, total, err := db.ListModerationLogs(r.Context(), h.pool, targetUserID, page, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load moderation logs")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"logs":    logs,
		"total":   total,
		"page":    page,
		"limit":   limit,
	})
}

func (h *ModerationHandler) ListComments(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	tracker := strings.ToLower(strings.TrimSpace(q.Get("tracker")))
	search := strings.TrimSpace(q.Get("search"))

	var userID *int64
	if raw := strings.TrimSpace(q.Get("user_id")); raw != "" {
		id, err := parsePositiveID(raw)
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid user_id filter")
			return
		}
		userID = &id
	}
	var deletedOnly *bool
	if raw := strings.TrimSpace(q.Get("deleted")); raw != "" {
		v := raw == "1" || raw == "true"
		deletedOnly = &v
	}

	page, limit := parsePagination(r, 25, 100)
	comments, total, err := db.ListCommentsModeration(r.Context(), h.pool, tracker, search, userID, deletedOnly, page, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load comments")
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

func handleCommentModError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, db.ErrCommentNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, db.ErrCommentDeleted),
		errors.Is(err, db.ErrAlreadyPinned),
		errors.Is(err, db.ErrNotPinned),
		errors.Is(err, db.ErrAlreadyLocked),
		errors.Is(err, db.ErrNotLocked):
		writeError(w, http.StatusBadRequest, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, "moderation action failed")
	}
}
