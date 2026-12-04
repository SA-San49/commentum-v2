package handlers

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"commentum/internal/dantotsu"
	"commentum/internal/db"
	"commentum/internal/discord"
	"commentum/internal/middleware"
	"commentum/internal/notify"

	"github.com/jackc/pgx/v5/pgxpool"
)

type ReportsHandler struct {
	pool       *pgxpool.Pool
	settings   *db.SettingsStore
	notifier   *notify.Service
	discordSvc *discord.Service
	dan        *dantotsu.Service
}

func NewReportsHandler(pool *pgxpool.Pool, settings *db.SettingsStore, notifier *notify.Service, discordSvc *discord.Service, dan *dantotsu.Service) *ReportsHandler {
	return &ReportsHandler{pool: pool, settings: settings, notifier: notifier, discordSvc: discordSvc, dan: dan}
}

var validReportReasons = map[string]bool{
	"spam":       true,
	"offensive":  true,
	"harassment": true,
	"spoiler":    true,
	"nsfw":       true,
	"off_topic":  true,
	"other":      true,
}

type createReportRequest struct {
	Reason string `json:"reason"`
	Notes  string `json:"notes"`
}

func (h *ReportsHandler) Create(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if rejectIfRestricted(w, user) {
		return
	}

	cfg := h.settings.Get(r.Context())
	if !cfg.ReportingEnabled {
		writeError(w, http.StatusServiceUnavailable, "reporting system is disabled")
		return
	}

	commentID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid comment id")
		return
	}

	var req createReportRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	reason := strings.ToLower(strings.TrimSpace(req.Reason))
	if !validReportReasons[reason] {
		writeError(w, http.StatusBadRequest, "invalid reason (expected spam, offensive, harassment, spoiler, nsfw, off_topic, or other)")
		return
	}

	report, err := db.CreateReport(r.Context(), h.pool, commentID, user.ID, reason, req.Notes, cfg)
	if err != nil {
		var rlErr *db.RateLimitError
		switch {
		case errors.As(err, &rlErr):
			w.Header().Set("Retry-After", strconv.Itoa(rlErr.RetryAfter))
			writeJSON(w, http.StatusTooManyRequests, map[string]any{
				"success":     false,
				"error":       rlErr.Message,
				"retry_after": rlErr.RetryAfter,
			})
		case errors.Is(err, db.ErrCommentNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, db.ErrCommentDeleted), errors.Is(err, db.ErrAlreadyReported):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, db.ErrSelfReport):
			writeError(w, http.StatusForbidden, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to create report")
		}
		return
	}

	var targetClientID int64
	if h.notifier != nil || h.dan != nil || h.discordSvc != nil {
		if target, err := db.GetCommentByID(r.Context(), h.pool, commentID, nil, false); err == nil {
			targetClientID = target.ClientID
			if h.notifier != nil && target.AuthorUserID() != user.ID {
				uid := user.ID
				cid := target.ID
				mid := target.MediaID
				h.notifier.DispatchAsync(notify.Event{
					Type:         "report_filed",
					TargetUserID: target.AuthorUserID(),
					ActorID:      &uid,
					ActorName:    user.Username,
					CommentID:    &cid,
					MediaID:      &mid,
					Title:        "Comment Reported",
					Body:         "Your comment was reported. Reason: " + reason,
				})
			}
			if h.dan != nil {
				authorName := ""
				reportedID := strconv.FormatInt(target.AuthorUserID(), 10)
				if target.Author != nil {
					authorName = target.Author.Username
					if al, ok := target.Author.LinkedAccounts["anilist"]; ok && al.ProviderUserID != "" {
						reportedID = al.ProviderUserID
					}
				}
				h.dan.PushReportAsync(user.ID, commentID, authorName, user.Username, reportedID)
			}
		}
	}

	if h.discordSvc != nil {
		h.discordSvc.DispatchClientAsync("report_filed", targetClientID, discord.Embed{
			Title:       "Report Filed",
			Description: "Comment #" + strconv.FormatInt(commentID, 10) + " reported for `" + reason + "`",
			Color:       0xFEE75C,
			Fields: []discord.EmbedField{
				{Name: "Reporter", Value: user.Username, Inline: true},
				{Name: "Report ID", Value: strconv.FormatInt(report.ID, 10), Inline: true},
			},
		})
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"success": true,
		"report":  report,
	})
}

func (h *ReportsHandler) Queue(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	status := strings.ToLower(strings.TrimSpace(q.Get("status")))
	if status == "" {
		status = "pending"
	}
	switch status {
	case "pending", "resolved", "dismissed":
	default:
		writeError(w, http.StatusBadRequest, "invalid status filter (expected pending, resolved, or dismissed)")
		return
	}

	page, limit := parsePagination(r, 25, 100)
	items, total, err := db.GetReportsQueue(r.Context(), h.pool, status, page, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load reports queue")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"reports": items,
		"total":   total,
		"page":    page,
		"limit":   limit,
	})
}

type resolveReportRequest struct {
	Resolution    string      `json:"resolution"`
	ReviewNotes   string      `json:"review_notes"`
	DeleteComment db.BoolFlag `json:"delete_comment"`
}

func (h *ReportsHandler) Resolve(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	reportID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid report id")
		return
	}

	var req resolveReportRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	res := strings.ToLower(strings.TrimSpace(req.Resolution))
	if res != "resolved" && res != "dismissed" {
		writeError(w, http.StatusBadRequest, "resolution must be resolved or dismissed")
		return
	}

	updated, err := db.ResolveReport(r.Context(), h.pool, reportID, user.ID, res, req.ReviewNotes, bool(req.DeleteComment))
	if err != nil {
		switch {
		case errors.Is(err, db.ErrReportNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, db.ErrInvalidReportState):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to resolve report")
		}
		return
	}

	if h.notifier != nil {
		if target, err := db.GetCommentByID(r.Context(), h.pool, updated.CommentID, nil, false); err == nil && target.AuthorUserID() != user.ID {
			uid := user.ID
			cid := target.ID
			mid := target.MediaID
			evType := "report_resolved"
			title := "Report Resolved"
			if res == "dismissed" {
				evType = "report_dismissed"
				title = "Report Dismissed"
			}
			h.notifier.DispatchAsync(notify.Event{
				Type:         evType,
				TargetUserID: target.AuthorUserID(),
				ActorID:      &uid,
				ActorName:    user.Username,
				CommentID:    &cid,
				MediaID:      &mid,
				Title:        title,
				Body:         "A report on your comment was " + res + ".",
			})
		}
	}

	if h.discordSvc != nil {
		h.discordSvc.DispatchAsync("report_"+res, discord.Embed{
			Title:       "Report " + res,
			Description: "Report #" + strconv.FormatInt(updated.ID, 10) + " on Comment #" + strconv.FormatInt(updated.CommentID, 10) + " marked `" + res + "` by " + user.Username,
			Color:       0x5865F2,
		})
	}
	if req.DeleteComment && h.dan != nil {
		h.dan.PushDeleteAsync(user.ID, updated.CommentID, true)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"report":  updated,
	})
}

func parsePagination(r *http.Request, defaultLimit, maxLimit int) (int, int) {
	page := 1
	limit := defaultLimit
	if p, err := strconv.Atoi(r.URL.Query().Get("page")); err == nil && p > 0 {
		page = p
	}
	if l, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && l > 0 {
		if l > maxLimit {
			l = maxLimit
		}
		limit = l
	}
	return page, limit
}
