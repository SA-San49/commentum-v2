"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Check, Flag, Lock, Pin, Trash2, Unlock, UserX, Volume2, VolumeX } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { BannerMessage, Card, PageHeader, PaginationBar, RolePills } from "@/components/UI";
import type { CommentItem, ModLogItem, ReportItem, UserProfile } from "@/lib/types";

export type ModSection = "mod-reports" | "mod-comments" | "mod-users" | "mod-logs";

export function ModerationWorkspace({ section }: { section: ModSection }) {
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Reports state
  const [reports, setReports] = useState<ReportItem[]>([]);
  const [reportsTotal, setReportsTotal] = useState(0);
  const [reportsPage, setReportsPage] = useState(1);
  const [reportsLimit, setReportsLimit] = useState(25);
  const [reportStatusFilter, setReportStatusFilter] = useState("pending");

  // Comments Explorer state
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [commentsTotal, setCommentsTotal] = useState(0);
  const [commentsPage, setCommentsPage] = useState(1);
  const [commentsLimit, setCommentsLimit] = useState(25);
  const [commentQuery, setCommentQuery] = useState("");
  const [commentTracker, setCommentTracker] = useState("");
  const [commentUserFilter, setCommentUserFilter] = useState("");
  const [deletedOnlyFilter, setDeletedOnlyFilter] = useState<"" | "false" | "true">("");

  // Users Lookup state
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [usersTotal, setUsersTotal] = useState(0);
  const [usersPage, setUsersPage] = useState(1);
  const [usersLimit, setUsersLimit] = useState(25);
  const [userQuery, setUserQuery] = useState("");
  const [userRoleFilter, setUserRoleFilter] = useState("");
  const [userBannedFilter, setUserBannedFilter] = useState<"" | "true" | "false">("");
  const [userMutedFilter, setUserMutedFilter] = useState<"" | "true" | "false">("");

  // Mod Logs state
  const [logs, setLogs] = useState<ModLogItem[]>([]);
  const [logsTotal, setLogsTotal] = useState(0);
  const [logsPage, setLogsPage] = useState(1);
  const [logsLimit, setLogsLimit] = useState(30);
  const [logsUserFilter, setLogsUserFilter] = useState("");

  const loadReports = useCallback(async () => {
    try {
      const res = await apiFetch<{ reports: ReportItem[]; total: number }>(
        `/v1/reports?status=${reportStatusFilter}&page=${reportsPage}&limit=${reportsLimit}`
      );
      setReports(res.reports || []);
      setReportsTotal(res.total || 0);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load reports" });
    }
  }, [reportStatusFilter, reportsPage, reportsLimit]);

  const loadComments = useCallback(async () => {
    const qs = new URLSearchParams({
      page: String(commentsPage),
      limit: String(commentsLimit),
    });
    if (commentQuery.trim()) qs.set("search", commentQuery.trim());
    if (commentTracker) qs.set("tracker", commentTracker);
    if (commentUserFilter.trim()) qs.set("user_id", commentUserFilter.trim());
    if (deletedOnlyFilter) qs.set("deleted", deletedOnlyFilter);

    try {
      const res = await apiFetch<{ comments: CommentItem[]; total: number }>(
        `/v1/moderation/comments?${qs.toString()}`
      );
      setComments(res.comments || []);
      setCommentsTotal(res.total || 0);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load comments" });
    }
  }, [commentsPage, commentsLimit, commentQuery, commentTracker, commentUserFilter, deletedOnlyFilter]);

  const loadUsers = useCallback(async () => {
    const qs = new URLSearchParams({
      page: String(usersPage),
      limit: String(usersLimit),
    });
    if (userQuery.trim()) qs.set("q", userQuery.trim());
    if (userRoleFilter) qs.set("role", userRoleFilter);
    if (userBannedFilter) qs.set("banned", userBannedFilter);
    if (userMutedFilter) qs.set("muted", userMutedFilter);

    try {
      const res = await apiFetch<{ users: UserProfile[]; total: number }>(`/v1/users?${qs.toString()}`);
      setUsers(res.users || []);
      setUsersTotal(res.total || 0);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load users" });
    }
  }, [usersPage, usersLimit, userQuery, userRoleFilter, userBannedFilter, userMutedFilter]);

  const loadLogs = useCallback(async () => {
    const qs = new URLSearchParams({ page: String(logsPage), limit: String(logsLimit) });
    if (logsUserFilter.trim()) qs.set("user_id", logsUserFilter.trim());
    try {
      const res = await apiFetch<{ logs: ModLogItem[]; total: number }>(`/v1/moderation/logs?${qs.toString()}`);
      setLogs(res.logs || []);
      setLogsTotal(res.total || 0);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load logs" });
    }
  }, [logsPage, logsLimit, logsUserFilter]);

  useEffect(() => {
    if (section === "mod-reports") void loadReports();
    if (section === "mod-comments") void loadComments();
    if (section === "mod-users") void loadUsers();
    if (section === "mod-logs") void loadLogs();
  }, [section, loadReports, loadComments, loadUsers, loadLogs]);

  const handleResolveReport = async (id: number, resolution: "resolved" | "dismissed", deleteComment: boolean) => {
    const notes = window.prompt("Review notes (optional):", `Reviewed via portal (${resolution})`) ?? "";
    setNotice(null);
    try {
      await apiFetch(`/v1/reports/${id}/resolve`, {
        method: "POST",
        body: JSON.stringify({
          resolution,
          delete_comment: deleteComment ? 1 : 0,
          review_notes: notes,
        }),
      });
      setNotice({ type: "success", text: `Report #${id} ${resolution}.` });
      void loadReports();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to resolve report" });
    }
  };

  const handleTogglePin = async (c: CommentItem) => {
    try {
      await apiFetch(`/v1/comments/${c.id}/pin`, { method: c.pinned ? "DELETE" : "POST" });
      void loadComments();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Pin toggle failed" });
    }
  };

  const handleToggleLock = async (c: CommentItem) => {
    try {
      await apiFetch(`/v1/comments/${c.id}/lock`, { method: c.locked ? "DELETE" : "POST" });
      void loadComments();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Lock toggle failed" });
    }
  };

  const handleDeleteComment = async (id: number) => {
    if (!window.confirm(`Mod-delete comment #${id}?`)) return;
    try {
      await apiFetch(`/v1/comments/${id}`, { method: "DELETE" });
      setNotice({ type: "success", text: `Comment #${id} deleted.` });
      void loadComments();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Delete failed" });
    }
  };

  const handleWarn = async (uid: number) => {
    const reason = window.prompt("Warning reason:", "Please follow community guidelines.");
    if (reason === null) return;
    try {
      await apiFetch(`/v1/users/${uid}/warn`, { method: "POST", body: JSON.stringify({ reason }) });
      setNotice({ type: "success", text: `Warned user #${uid}.` });
      void loadUsers();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Warn failed" });
    }
  };

  const handleUnwarn = async (uid: number) => {
    try {
      await apiFetch(`/v1/users/${uid}/unwarn`, { method: "POST", body: JSON.stringify({ reason: "Removed by staff" }) });
      setNotice({ type: "success", text: `Removed warning from user #${uid}.` });
      void loadUsers();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Unwarn failed" });
    }
  };

  const handleMuteToggle = async (u: UserProfile) => {
    try {
      if (u.restrictions.muted === 1) {
        await apiFetch(`/v1/users/${u.id}/mute`, { method: "DELETE" });
        setNotice({ type: "success", text: `Unmuted ${u.username}.` });
      } else {
        const hrs = Number(window.prompt("Mute duration in hours:", "24") || "24");
        const reason = window.prompt("Mute reason:", "Moderated via portal") || "Moderated via portal";
        await apiFetch(`/v1/users/${u.id}/mute`, {
          method: "POST",
          body: JSON.stringify({ duration_hours: hrs, reason }),
        });
        setNotice({ type: "success", text: `Muted ${u.username} for ${hrs}h.` });
      }
      void loadUsers();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Mute toggle failed" });
    }
  };

  return (
    <div className="space-y-5">
      {notice && <BannerMessage type={notice.type} message={notice.text} onClose={() => setNotice(null)} />}

      {section === "mod-reports" && (
        <div className="space-y-5">
          <PageHeader title="Reports Queue" description="Review reported comments with full context and notes" />

          <Card>
            <div className="mb-4 flex flex-wrap gap-2">
              {["pending", "resolved", "dismissed"].map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => {
                    setReportStatusFilter(s);
                    setReportsPage(1);
                  }}
                  className={`rounded-xl px-3.5 py-1.5 text-xs font-semibold capitalize ${
                    reportStatusFilter === s ? "bg-indigo-600 text-white" : "bg-white/5 text-slate-300 hover:text-white"
                  }`}
                >
                  {s}
                </button>
              ))}
            </div>

            {reports.length === 0 ? (
              <p className="py-6 text-center text-sm text-slate-400">No {reportStatusFilter} reports.</p>
            ) : (
              <div className="space-y-3">
                {reports.map((r) => (
                  <div key={r.id} className="rounded-xl border border-white/10 bg-slate-950/65 p-4 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-semibold text-white">
                        <Flag className="mr-1.5 inline h-3.5 w-3.5 text-amber-400" />
                        Report #{r.id} · Comment #{r.comment_id} by {r.author_username || `User #${r.author_id || "?"}`}
                      </div>
                      <span className="rounded bg-amber-500/20 px-2 py-0.5 text-[11px] text-amber-200">{r.reason}</span>
                    </div>
                    <div className="mt-1 text-slate-400">
                      Reported by {r.reporter_username || `User #${r.reporter_id}`} · {new Date(r.created_at).toLocaleString()}
                    </div>
                    {r.comment_content && (
                      <p className="mt-2.5 rounded-lg bg-slate-900/90 p-3 text-slate-200">{r.comment_content}</p>
                    )}
                    {r.review_notes && <div className="mt-2 text-indigo-300">Notes: {r.review_notes}</div>}
                    {r.status === "pending" && (
                      <div className="mt-3 flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => handleResolveReport(r.id, "resolved", true)}
                          className="inline-flex items-center gap-1 rounded-lg bg-rose-600/80 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500"
                        >
                          <Trash2 className="h-3 w-3" /> Delete & Resolve
                        </button>
                        <button
                          type="button"
                          onClick={() => handleResolveReport(r.id, "resolved", false)}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/80 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
                        >
                          <Check className="h-3 w-3" /> Resolve
                        </button>
                        <button
                          type="button"
                          onClick={() => handleResolveReport(r.id, "dismissed", false)}
                          className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs text-slate-200 hover:bg-white/10"
                        >
                          Dismiss
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            <PaginationBar
              page={reportsPage}
              limit={reportsLimit}
              total={reportsTotal}
              onPageChange={setReportsPage}
              onLimitChange={(l) => {
                setReportsLimit(l);
                setReportsPage(1);
              }}
            />
          </Card>
        </div>
      )}

      {section === "mod-comments" && (
        <div className="space-y-5">
          <PageHeader
            title="Comments Explorer"
            description="Filter and moderate all comments across AniList, MAL, SIMKL, and custom scopes"
          />

          <Card>
            <div className="mb-4 flex flex-wrap gap-2.5">
              <input
                value={commentQuery}
                onChange={(e) => {
                  setCommentQuery(e.target.value);
                  setCommentsPage(1);
                }}
                placeholder="Search content..."
                className="flex-1 min-w-[180px] rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white focus:outline-none"
              />
              <select
                value={commentTracker}
                onChange={(e) => {
                  setCommentTracker(e.target.value);
                  setCommentsPage(1);
                }}
                className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                <option value="">All Trackers</option>
                <option value="anilist">AniList</option>
                <option value="mal">MyAnimeList</option>
                <option value="simkl">SIMKL</option>
                <option value="other">Other</option>
              </select>
              <input
                value={commentUserFilter}
                onChange={(e) => {
                  setCommentUserFilter(e.target.value);
                  setCommentsPage(1);
                }}
                placeholder="User ID..."
                className="w-28 rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white focus:outline-none"
              />
              <select
                value={deletedOnlyFilter}
                onChange={(e) => {
                  setDeletedOnlyFilter(e.target.value as "" | "false" | "true");
                  setCommentsPage(1);
                }}
                className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                <option value="">All Comments</option>
                <option value="false">Active Only</option>
                <option value="true">Deleted Only</option>
              </select>
            </div>

            <div className="space-y-3">
              {comments.map((c) => (
                <div key={c.id} className="rounded-xl border border-white/10 bg-slate-950/60 p-4 text-xs">
                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-slate-400">
                    <span>
                      #{c.id} · <strong className="text-white">{c.author?.username || "User"}</strong> (#{c.author?.id}) ·{" "}
                      <span className="uppercase">{c.tracker}</span>
                      {c.media_ids?.anilist ? ` · AL #${c.media_ids.anilist}` : ""}
                    </span>
                    <div className="flex items-center gap-2">
                      {c.pinned === 1 && <span className="text-indigo-300 font-semibold">Pinned</span>}
                      {c.locked === 1 && <span className="text-amber-300 font-semibold">Locked</span>}
                      {c.deleted === 1 && <span className="text-rose-400 font-semibold">Deleted</span>}
                      <span>{new Date(c.created_at).toLocaleString()}</span>
                    </div>
                  </div>
                  <p className="break-words text-sm text-slate-200">{c.content}</p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => handleTogglePin(c)}
                      className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-white/10"
                    >
                      <Pin className="h-3 w-3" /> {c.pinned ? "Unpin" : "Pin"}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleLock(c)}
                      className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-white/10"
                    >
                      {c.locked ? <Unlock className="h-3 w-3" /> : <Lock className="h-3 w-3" />}
                      {c.locked ? "Unlock" : "Lock"}
                    </button>
                    {c.deleted === 0 && (
                      <button
                        type="button"
                        onClick={() => handleDeleteComment(c.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-[11px] text-rose-200 hover:bg-rose-500/20"
                      >
                        <Trash2 className="h-3 w-3" /> Delete
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <PaginationBar
              page={commentsPage}
              limit={commentsLimit}
              total={commentsTotal}
              onPageChange={setCommentsPage}
              onLimitChange={(l) => {
                setCommentsLimit(l);
                setCommentsPage(1);
              }}
            />
          </Card>
        </div>
      )}

      {section === "mod-users" && (
        <div className="space-y-5">
          <PageHeader title="Users Moderation" description="Filter community accounts to warn, unwarn, or mute/unmute" />

          <Card>
            <div className="mb-4 flex flex-wrap gap-2.5">
              <input
                value={userQuery}
                onChange={(e) => {
                  setUserQuery(e.target.value);
                  setUsersPage(1);
                }}
                placeholder="Search username or tracker ID..."
                className="flex-1 min-w-[180px] rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white focus:outline-none"
              />
              <select
                value={userRoleFilter}
                onChange={(e) => {
                  setUserRoleFilter(e.target.value);
                  setUsersPage(1);
                }}
                className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                <option value="">All Roles</option>
                <option value="user">User</option>
                <option value="app_owner">Developer</option>
                <option value="moderator">Moderator</option>
                <option value="admin">Admin</option>
                <option value="super_admin">Super Admin</option>
                <option value="owner">Owner</option>
              </select>
              <select
                value={userBannedFilter}
                onChange={(e) => {
                  setUserBannedFilter(e.target.value as "" | "true" | "false");
                  setUsersPage(1);
                }}
                className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                <option value="">Any Ban Status</option>
                <option value="true">Banned Only</option>
                <option value="false">Not Banned</option>
              </select>
              <select
                value={userMutedFilter}
                onChange={(e) => {
                  setUserMutedFilter(e.target.value as "" | "true" | "false");
                  setUsersPage(1);
                }}
                className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                <option value="">Any Mute Status</option>
                <option value="true">Muted Only</option>
                <option value="false">Not Muted</option>
              </select>
            </div>

            <div className="space-y-2.5">
              {users.map((u) => (
                <div
                  key={u.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-slate-950/60 p-3.5 text-xs"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-white">
                        {u.username} <span className="text-slate-400">#{u.id}</span>
                      </span>
                      <RolePills user={u} />
                    </div>
                    <div className="text-[11px] text-slate-400">
                      Warnings: {u.restrictions.warnings_count} · {u.restrictions.banned ? "Banned" : u.restrictions.muted ? "Muted" : "Active"} · Primary: {u.primary_tracker}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => handleWarn(u.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-200 hover:bg-amber-500/20"
                    >
                      <UserX className="h-3 w-3" /> Warn
                    </button>
                    {u.restrictions.warnings_count > 0 && (
                      <button
                        type="button"
                        onClick={() => handleUnwarn(u.id)}
                        className="rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-white/10"
                      >
                        Unwarn
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleMuteToggle(u)}
                      className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-white/10"
                    >
                      {u.restrictions.muted ? <Volume2 className="h-3 w-3" /> : <VolumeX className="h-3 w-3" />}
                      {u.restrictions.muted ? "Unmute" : "Mute"}
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <PaginationBar
              page={usersPage}
              limit={usersLimit}
              total={usersTotal}
              onPageChange={setUsersPage}
              onLimitChange={(l) => {
                setUsersLimit(l);
                setUsersPage(1);
              }}
            />
          </Card>
        </div>
      )}

      {section === "mod-logs" && (
        <div className="space-y-5">
          <PageHeader title="Moderation Audit Logs" description="Full chronological staff action audit trail" />

          <Card>
            <div className="mb-4 flex gap-3">
              <input
                value={logsUserFilter}
                onChange={(e) => {
                  setLogsUserFilter(e.target.value);
                  setLogsPage(1);
                }}
                placeholder="Filter by target User ID..."
                className="w-56 rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white focus:outline-none"
              />
            </div>

            <div className="space-y-2 text-xs">
              {logs.length === 0 ? (
                <p className="py-6 text-center text-sm text-slate-400">No moderation logs recorded.</p>
              ) : (
                logs.map((l) => (
                  <div
                    key={l.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-slate-950/60 px-4 py-2.5"
                  >
                    <div>
                      <span className="font-semibold text-indigo-300">{l.action}</span> · by{" "}
                      <span className="text-white">{l.moderator_username || `#${l.moderator_id}`}</span>
                      {l.target_username && <span className="text-slate-300"> on {l.target_username}</span>}
                      {l.target_comment_id && <span className="text-slate-400"> (comment #{l.target_comment_id})</span>}
                      {l.reason && <span className="text-slate-400"> — {l.reason}</span>}
                    </div>
                    <span className="text-[11px] text-slate-500">{new Date(l.created_at).toLocaleString()}</span>
                  </div>
                ))
              )}
            </div>

            <PaginationBar
              page={logsPage}
              limit={logsLimit}
              total={logsTotal}
              onPageChange={setLogsPage}
              onLimitChange={(l) => {
                setLogsLimit(l);
                setLogsPage(1);
              }}
            />
          </Card>
        </div>
      )}
    </div>
  );
}
