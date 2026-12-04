"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Check, Flag, Lock, Pin, Search, Trash2, Unlock, UserX, Volume2, VolumeX } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { BannerMessage, Card } from "@/components/UI";
import type { CommentItem, ModLogItem, ReportItem, UserProfile } from "@/lib/types";

export function ModerationWorkspace() {
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [reports, setReports] = useState<ReportItem[]>([]);
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [logs, setLogs] = useState<ModLogItem[]>([]);

  const [commentQuery, setCommentQuery] = useState("");
  const [userQuery, setUserQuery] = useState("");

  const loadModeration = useCallback(async () => {
    const [repRes, comRes, usrRes, logRes] = await Promise.allSettled([
      apiFetch<{ reports: ReportItem[] }>("/v1/reports?status=pending"),
      apiFetch<{ comments: CommentItem[] }>(`/v1/moderation/comments?q=${encodeURIComponent(commentQuery)}`),
      apiFetch<{ users: UserProfile[] }>(`/v1/users?q=${encodeURIComponent(userQuery)}`),
      apiFetch<{ logs: ModLogItem[] }>("/v1/moderation/logs?limit=20"),
    ]);

    if (repRes.status === "fulfilled") setReports(repRes.value.reports || []);
    if (comRes.status === "fulfilled") setComments(comRes.value.comments || []);
    if (usrRes.status === "fulfilled") setUsers(usrRes.value.users || []);
    if (logRes.status === "fulfilled") setLogs(logRes.value.logs || []);
  }, [commentQuery, userQuery]);

  useEffect(() => {
    void loadModeration();
  }, [loadModeration]);

  const handleResolveReport = async (id: number, resolution: "resolved" | "dismissed", deleteComment: boolean) => {
    setNotice(null);
    try {
      await apiFetch(`/v1/reports/${id}/resolve`, {
        method: "POST",
        body: JSON.stringify({
          resolution,
          delete_comment: deleteComment ? 1 : 0,
          review_notes: `Reviewed from portal (${resolution})`,
        }),
      });
      setNotice({ type: "success", text: `Report #${id} ${resolution}.` });
      void loadModeration();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to resolve report" });
    }
  };

  const handleTogglePin = async (c: CommentItem) => {
    setNotice(null);
    try {
      await apiFetch(`/v1/comments/${c.id}/pin`, { method: c.pinned ? "DELETE" : "POST" });
      void loadModeration();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Pin toggle failed" });
    }
  };

  const handleToggleLock = async (c: CommentItem) => {
    setNotice(null);
    try {
      await apiFetch(`/v1/comments/${c.id}/lock`, { method: c.locked ? "DELETE" : "POST" });
      void loadModeration();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Lock toggle failed" });
    }
  };

  const handleDeleteComment = async (id: number) => {
    setNotice(null);
    try {
      await apiFetch(`/v1/comments/${id}`, { method: "DELETE" });
      setNotice({ type: "success", text: `Comment #${id} deleted.` });
      void loadModeration();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Delete failed" });
    }
  };

  const handleWarn = async (uid: number) => {
    const reason = window.prompt("Warning reason:", "Please follow community guidelines.");
    if (reason === null) return;
    try {
      await apiFetch(`/v1/users/${uid}/warn`, {
        method: "POST",
        body: JSON.stringify({ reason }),
      });
      setNotice({ type: "success", text: `Warned user #${uid}.` });
      void loadModeration();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Warn failed" });
    }
  };

  const handleMuteToggle = async (u: UserProfile) => {
    try {
      if (u.restrictions.muted === 1) {
        await apiFetch(`/v1/users/${u.id}/mute`, { method: "DELETE" });
        setNotice({ type: "success", text: `Unmuted ${u.username}.` });
      } else {
        const hrs = Number(window.prompt("Mute duration in hours:", "24") || "24");
        await apiFetch(`/v1/users/${u.id}/mute`, {
          method: "POST",
          body: JSON.stringify({ duration_hours: hrs, reason: "Moderated via portal" }),
        });
        setNotice({ type: "success", text: `Muted ${u.username} for ${hrs}h.` });
      }
      void loadModeration();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Mute toggle failed" });
    }
  };

  return (
    <div className="space-y-6">
      {notice && <BannerMessage type={notice.type} message={notice.text} onClose={() => setNotice(null)} />}

      {/* Reports Queue */}
      <Card title="Pending Reports Queue" subtitle={`${reports.length} open report(s)`}>
        {reports.length === 0 ? (
          <p className="text-xs text-slate-400">Queue is clear — no pending reports.</p>
        ) : (
          <div className="space-y-3">
            {reports.map((r) => (
              <div key={r.id} className="rounded-xl border border-white/10 bg-slate-950/65 p-3.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold text-white">
                    <Flag className="mr-1.5 inline h-3.5 w-3.5 text-amber-400" />
                    Report #{r.id} · Comment #{r.comment_id} by {r.author_username || `User #${r.author_id || "?"}`}
                  </div>
                  <span className="rounded bg-amber-500/20 px-2 py-0.5 text-[11px] text-amber-200">{r.reason}</span>
                </div>
                {r.comment_content && (
                  <p className="mt-2 rounded-lg bg-slate-900/90 p-2.5 text-slate-300">{r.comment_content}</p>
                )}
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => handleResolveReport(r.id, "resolved", true)}
                    className="inline-flex items-center gap-1 rounded-lg bg-rose-600/80 px-3 py-1 text-xs font-medium text-white hover:bg-rose-500"
                  >
                    <Trash2 className="h-3 w-3" /> Delete & Resolve
                  </button>
                  <button
                    type="button"
                    onClick={() => handleResolveReport(r.id, "resolved", false)}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/80 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-500"
                  >
                    <Check className="h-3 w-3" /> Resolve
                  </button>
                  <button
                    type="button"
                    onClick={() => handleResolveReport(r.id, "dismissed", false)}
                    className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-3 py-1 text-xs text-slate-200 hover:bg-white/10"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Comments Explorer + User Lookup */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card
          title="Comments Inspector"
          subtitle="Search comments across all threads"
          action={
            <div className="flex items-center gap-1.5 rounded-xl border border-white/10 bg-slate-950 px-2.5 py-1">
              <Search className="h-3.5 w-3.5 text-slate-400" />
              <input
                value={commentQuery}
                onChange={(e) => setCommentQuery(e.target.value)}
                placeholder="Search text..."
                className="w-36 bg-transparent text-xs text-white focus:outline-none"
              />
            </div>
          }
        >
          <div className="max-h-96 space-y-2.5 overflow-y-auto pr-1">
            {comments.map((c) => (
              <div key={c.id} className="rounded-xl border border-white/10 bg-slate-950/60 p-3 text-xs">
                <div className="mb-1 flex items-center justify-between text-slate-400">
                  <span>
                    #{c.id} · {c.author?.username || "User"} ({c.tracker})
                  </span>
                  <div className="flex items-center gap-1.5">
                    {c.pinned === 1 && <span className="text-indigo-300">Pinned</span>}
                    {c.locked === 1 && <span className="text-amber-300">Locked</span>}
                    {c.deleted === 1 && <span className="text-rose-400">Deleted</span>}
                  </div>
                </div>
                <p className="text-slate-200">{c.content}</p>
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleTogglePin(c)}
                    className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-slate-200 hover:bg-white/10"
                  >
                    <Pin className="h-3 w-3" /> {c.pinned ? "Unpin" : "Pin"}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleToggleLock(c)}
                    className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-slate-200 hover:bg-white/10"
                  >
                    {c.locked ? <Unlock className="h-3 w-3" /> : <Lock className="h-3 w-3" />}
                    {c.locked ? "Unlock" : "Lock"}
                  </button>
                  {c.deleted === 0 && (
                    <button
                      type="button"
                      onClick={() => handleDeleteComment(c.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-200 hover:bg-rose-500/20"
                    >
                      <Trash2 className="h-3 w-3" /> Delete
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </Card>

        <Card
          title="Users Lookup (Moderation)"
          subtitle="Warn or mute users"
          action={
            <div className="flex items-center gap-1.5 rounded-xl border border-white/10 bg-slate-950 px-2.5 py-1">
              <Search className="h-3.5 w-3.5 text-slate-400" />
              <input
                value={userQuery}
                onChange={(e) => setUserQuery(e.target.value)}
                placeholder="Username or ID..."
                className="w-36 bg-transparent text-xs text-white focus:outline-none"
              />
            </div>
          }
        >
          <div className="max-h-96 space-y-2.5 overflow-y-auto pr-1">
            {users.map((u) => (
              <div key={u.id} className="flex items-center justify-between rounded-xl border border-white/10 bg-slate-950/60 p-3 text-xs">
                <div>
                  <div className="font-semibold text-white">
                    {u.username} <span className="text-slate-400">#{u.id}</span>
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Warnings: {u.restrictions.warnings_count} · {u.restrictions.muted ? "Muted" : "Active"}
                  </div>
                </div>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleWarn(u.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-200 hover:bg-amber-500/20"
                  >
                    <UserX className="h-3 w-3" /> Warn
                  </button>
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
        </Card>
      </div>

      {/* Audit Logs */}
      <Card title="Recent Moderation Audit Logs" subtitle="Latest staff moderation actions">
        <div className="max-h-60 space-y-2 overflow-y-auto pr-1 text-xs">
          {logs.length === 0 ? (
            <p className="text-slate-400">No moderation logs recorded.</p>
          ) : (
            logs.map((l) => (
              <div key={l.id} className="flex flex-wrap items-center justify-between rounded-xl border border-white/10 bg-slate-950/50 px-3 py-2">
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
      </Card>
    </div>
  );
}
