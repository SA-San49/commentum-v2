"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  Activity,
  Ban,
  Bot,
  Check,
  Download,
  Megaphone,
  Plus,
  RefreshCw,
  Save,
  Settings,
  ShieldCheck,
  X,
} from "lucide-react";
import { apiFetch, getApiBase, getStoredTokens } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import { BannerMessage, Card, CopyBox, InputField, RolePills } from "@/components/UI";
import type {
  AccessRequest,
  AnnouncementItem,
  ClientApp,
  DiscordServerConfig,
  SystemStats,
  UserProfile,
} from "@/lib/types";

export function AdminOwnerWorkspace() {
  const { user } = useAuth();
  const isOwnerOrSuper = user?.is_owner === 1 || user?.is_super_admin === 1;

  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [stats, setStats] = useState<SystemStats | null>(null);
  const [requests, setRequests] = useState<AccessRequest[]>([]);
  const [apps, setApps] = useState<ClientApp[]>([]);
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [announcements, setAnnouncements] = useState<AnnouncementItem[]>([]);
  const [discordServers, setDiscordServers] = useState<DiscordServerConfig[]>([]);
  const [settingsJson, setSettingsJson] = useState("{}");
  const [userSearch, setUserSearch] = useState("");
  const [newApiToken, setNewApiToken] = useState("");

  // Admin Create App form
  const [createAppName, setCreateAppName] = useState("");
  const [createAppPlatform, setCreateAppPlatform] = useState("android");
  const [createAppWebsite, setCreateAppWebsite] = useState("");
  const [createAppOwnerId, setCreateAppOwnerId] = useState("");

  // Global announcement composer
  const [annTitle, setAnnTitle] = useState("");
  const [annShort, setAnnShort] = useState("");
  const [annFull, setAnnFull] = useState("");

  // Media mapping quick form
  const [mapAL, setMapAL] = useState("");
  const [mapMAL, setMapMAL] = useState("");
  const [mapSimkl, setMapSimkl] = useState("");
  const [mapType, setMapType] = useState("ANIME");

  const loadAll = useCallback(async () => {
    const calls = await Promise.allSettled([
      apiFetch<{ stats: SystemStats }>("/v1/ops/stats"),
      apiFetch<{ requests: AccessRequest[] }>("/v1/ops/requests?status=pending"),
      apiFetch<{ apps: ClientApp[] }>("/v1/ops/apps"),
      apiFetch<{ users: UserProfile[] }>(`/v1/users?q=${encodeURIComponent(userSearch)}`),
      apiFetch<{ announcements: AnnouncementItem[] }>("/v1/announcements?status=all"),
      apiFetch<{ servers: DiscordServerConfig[] }>("/v1/ops/discord"),
      isOwnerOrSuper ? apiFetch<{ settings: Record<string, unknown> }>("/v1/ops/settings") : Promise.resolve(null),
    ]);

    if (calls[0].status === "fulfilled" && calls[0].value) setStats(calls[0].value.stats);
    if (calls[1].status === "fulfilled" && calls[1].value) setRequests(calls[1].value.requests || []);
    if (calls[2].status === "fulfilled" && calls[2].value) setApps(calls[2].value.apps || []);
    if (calls[3].status === "fulfilled" && calls[3].value) setUsers(calls[3].value.users || []);
    if (calls[4].status === "fulfilled" && calls[4].value) setAnnouncements(calls[4].value.announcements || []);
    if (calls[5].status === "fulfilled" && calls[5].value) setDiscordServers(calls[5].value.servers || []);
    if (calls[6].status === "fulfilled" && calls[6].value) {
      setSettingsJson(JSON.stringify(calls[6].value.settings || {}, null, 2));
    }
  }, [isOwnerOrSuper, userSearch]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleReviewRequest = async (id: number, action: "approve" | "reject") => {
    setNotice(null);
    const notes = action === "reject" ? window.prompt("Rejection reason:", "Does not meet requirements") || "" : "Approved via portal";
    try {
      const res = await apiFetch<{ api_token?: string }>(`/v1/ops/requests/${id}/${action}`, {
        method: "POST",
        body: JSON.stringify({ notes }),
      });
      if (res.api_token) setNewApiToken(res.api_token);
      setNotice({ type: "success", text: `Request #${id} ${action}d!` });
      void loadAll();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Action failed" });
    }
  };

  const handleCreateApp = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    try {
      const payload: Record<string, unknown> = {
        name: createAppName.trim(),
        platform: createAppPlatform,
        website_url: createAppWebsite.trim(),
      };
      if (createAppOwnerId.trim()) payload.owner_user_id = Number(createAppOwnerId.trim());
      const res = await apiFetch<{ api_token: string }>("/v1/ops/apps", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setNewApiToken(res.api_token);
      setCreateAppName("");
      setCreateAppWebsite("");
      setCreateAppOwnerId("");
      setNotice({ type: "success", text: "Created new client app & issued X-Api-Token!" });
      void loadAll();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Create app failed" });
    }
  };

  const handleRotateAppToken = async (id: number) => {
    try {
      const res = await apiFetch<{ api_token: string }>(`/v1/ops/apps/${id}/rotate-token`, { method: "POST" });
      setNewApiToken(res.api_token);
      setNotice({ type: "success", text: `Rotated token for app #${id}.` });
      void loadAll();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Rotate failed" });
    }
  };

  const handleToggleAppStatus = async (app: ClientApp) => {
    const next = app.status === "active" ? "suspended" : "active";
    try {
      await apiFetch(`/v1/ops/apps/${app.id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: next }),
      });
      setNotice({ type: "success", text: `${app.name} is now ${next}.` });
      void loadAll();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Status update failed" });
    }
  };

  const handleChangeRole = async (uid: number, role: string) => {
    try {
      await apiFetch(`/v1/users/${uid}/role`, {
        method: "PATCH",
        body: JSON.stringify({ role, reason: "Updated from owner/admin portal" }),
      });
      setNotice({ type: "success", text: `Updated user #${uid} role to ${role}.` });
      void loadAll();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Role update failed" });
    }
  };

  const handleBanToggle = async (u: UserProfile) => {
    try {
      if (u.restrictions.banned === 1) {
        await apiFetch(`/v1/users/${u.id}/ban`, { method: "DELETE" });
        setNotice({ type: "success", text: `Unbanned ${u.username}.` });
      } else {
        const reason = window.prompt(`Ban reason for ${u.username}:`, "Violated terms") || "Policy violation";
        await apiFetch(`/v1/users/${u.id}/ban`, {
          method: "POST",
          body: JSON.stringify({ reason }),
        });
        setNotice({ type: "success", text: `Banned ${u.username}.` });
      }
      void loadAll();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Ban update failed" });
    }
  };

  const handleAdjustPoints = async (u: UserProfile) => {
    const raw = window.prompt(`Adjust points for ${u.username} (positive or negative):`, "100");
    if (!raw) return;
    const pts = Number(raw);
    if (!Number.isFinite(pts) || pts === 0) return;
    try {
      await apiFetch(`/v1/users/${u.id}/points/adjust`, {
        method: "POST",
        body: JSON.stringify({ points: pts, reason: "Adjusted from control center" }),
      });
      setNotice({ type: "success", text: `Adjusted ${u.username} points by ${pts}.` });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Points adjust failed" });
    }
  };

  const handleCreateAnnouncement = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const created = await apiFetch<{ announcement: AnnouncementItem }>("/v1/announcements", {
        method: "POST",
        body: JSON.stringify({
          global: 1,
          title: annTitle.trim(),
          short_description: annShort.trim(),
          full_content: annFull.trim(),
          category: "announcement",
          priority: 1,
          pinned: 1,
        }),
      });
      if (created.announcement?.id) {
        await apiFetch(`/v1/announcements/${created.announcement.id}/publish`, { method: "POST" });
      }
      setAnnTitle("");
      setAnnShort("");
      setAnnFull("");
      setNotice({ type: "success", text: "Published global announcement!" });
      void loadAll();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to publish" });
    }
  };

  const handleToggleDiscordServer = async (srv: DiscordServerConfig) => {
    try {
      await apiFetch(`/v1/ops/discord/${srv.guild_id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: srv.enabled === 1 ? 0 : 1 }),
      });
      setNotice({ type: "success", text: `Updated Discord server ${srv.guild_name || srv.guild_id}.` });
      void loadAll();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Update failed" });
    }
  };

  const handleSyncCommands = async () => {
    try {
      await apiFetch("/v1/discord/sync-commands", { method: "POST" });
      setNotice({ type: "success", text: "Synced global Discord slash commands!" });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Sync failed" });
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const parsed = JSON.parse(settingsJson);
      await apiFetch("/v1/ops/settings", {
        method: "PATCH",
        body: JSON.stringify(parsed),
      });
      setNotice({ type: "success", text: "Saved runtime settings & invalidated cache!" });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Invalid JSON or save error" });
    }
  };

  const handleSaveMediaMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch("/v1/ops/media-mappings", {
        method: "POST",
        body: JSON.stringify({
          mappings: [
            {
              media_type: mapType,
              anilist_id: mapAL.trim() || undefined,
              mal_id: mapMAL.trim() || undefined,
              simkl_id: mapSimkl.trim() || undefined,
            },
          ],
        }),
      });
      setMapAL("");
      setMapMAL("");
      setMapSimkl("");
      setNotice({ type: "success", text: "Saved cross-tracker media mapping!" });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Mapping failed" });
    }
  };

  const handleDownloadBackup = async () => {
    try {
      const { accessToken } = getStoredTokens();
      const res = await fetch(`${getApiBase()}/v1/ops/backup/comments`, {
        headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `commentum-comments-backup-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Backup failed" });
    }
  };

  return (
    <div className="space-y-6">
      {notice && <BannerMessage type={notice.type} message={notice.text} onClose={() => setNotice(null)} />}

      {newApiToken && (
        <div className="rounded-2xl border border-amber-400/40 bg-amber-500/10 p-4 space-y-2">
          <div className="text-sm font-semibold text-amber-200">Issued X-Api-Token (copy now)</div>
          <CopyBox value={newApiToken} />
        </div>
      )}

      {/* Stats Grid */}
      {stats && (
        <div className="grid gap-3 grid-cols-2 md:grid-cols-4 lg:grid-cols-7">
          {[
            { label: "Users", val: stats.total_users },
            { label: "Apps", val: stats.total_clients },
            { label: "Comments", val: stats.total_comments },
            { label: "Reports", val: stats.pending_reports },
            { label: "Votes", val: stats.total_votes },
            { label: "Banned", val: stats.banned_users },
            { label: "Muted", val: stats.muted_users },
          ].map((s) => (
            <div key={s.label} className="rounded-2xl border border-white/10 bg-slate-900/65 p-3.5 text-center">
              <div className="text-xl font-bold text-white">{s.val.toLocaleString()}</div>
              <div className="text-[11px] uppercase tracking-wider text-slate-400">{s.label}</div>
            </div>
          ))}
        </div>
      )}

      {/* Pending Access Requests */}
      <Card title="Pending Access & App Requests" subtitle={`${requests.length} awaiting review`}>
        {requests.length === 0 ? (
          <p className="text-xs text-slate-400">No pending requests.</p>
        ) : (
          <div className="space-y-3">
            {requests.map((r) => (
              <div key={r.id} className="rounded-xl border border-white/10 bg-slate-950/65 p-3.5 text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold text-white">
                    #{r.id} · {r.request_type === "client_app" ? `App: ${r.app_name} (${r.app_platform})` : `Role: ${r.requested_role}`} — by{" "}
                    {r.username} (#{r.user_id})
                  </div>
                  {r.discord_server_id && (
                    <span className="rounded bg-indigo-500/20 px-2 py-0.5 text-indigo-200">
                      Discord Guild: {r.discord_server_id}
                    </span>
                  )}
                </div>
                <p className="text-slate-300">{r.reason}</p>
                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => handleReviewRequest(r.id, "approve")}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-500"
                  >
                    <Check className="h-3.5 w-3.5" /> Approve
                  </button>
                  <button
                    type="button"
                    onClick={() => handleReviewRequest(r.id, "reject")}
                    className="inline-flex items-center gap-1 rounded-lg bg-rose-600/80 px-3 py-1 text-xs font-medium text-white hover:bg-rose-500"
                  >
                    <X className="h-3.5 w-3.5" /> Reject
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Apps Registry & Create App */}
      <div className="grid gap-6 lg:grid-cols-3">
        <Card title="Registered Apps" subtitle="Manage tokens, status, and rate limits" className="lg:col-span-2">
          <div className="max-h-96 space-y-2.5 overflow-y-auto pr-1">
            {apps.map((a) => (
              <div key={a.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-slate-950/60 p-3 text-xs">
                <div>
                  <div className="font-semibold text-white">
                    {a.name} <span className="text-slate-400">({a.slug})</span>
                  </div>
                  <div className="text-[11px] text-slate-400">
                    #{a.id} · {a.platform} · Owner #{a.owner_user_id} · {a.rate_limit_rpm} RPM · {a.status}
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => handleRotateAppToken(a.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-200 hover:bg-amber-500/20"
                  >
                    <RefreshCw className="h-3 w-3" /> Rotate
                  </button>
                  <button
                    type="button"
                    onClick={() => handleToggleAppStatus(a)}
                    className="rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-white/10"
                  >
                    {a.status === "active" ? "Suspend" : "Activate"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </Card>

        <Card title="Create App Direct" subtitle="Issue an X-Api-Token immediately">
          <form onSubmit={handleCreateApp} className="space-y-3">
            <InputField label="App Name" value={createAppName} onChange={setCreateAppName} required />
            <InputField label="Platform" value={createAppPlatform} onChange={setCreateAppPlatform} placeholder="android / web / ios" />
            <InputField label="Website URL" value={createAppWebsite} onChange={setCreateAppWebsite} placeholder="https://..." />
            <InputField label="Owner User ID (optional)" value={createAppOwnerId} onChange={setCreateAppOwnerId} placeholder="Defaults to you" />
            <button type="submit" className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">
              <Plus className="h-4 w-4" /> Create App
            </button>
          </form>
        </Card>
      </div>

      {/* Users & Roles */}
      <Card
        title="Users & Roles Control"
        subtitle="Promote/demote roles, ban/unban, or adjust reward points"
        action={
          <input
            value={userSearch}
            onChange={(e) => setUserSearch(e.target.value)}
            placeholder="Filter users..."
            className="rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white focus:outline-none"
          />
        }
      >
        <div className="max-h-96 space-y-2.5 overflow-y-auto pr-1">
          {users.map((u) => (
            <div key={u.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-slate-950/60 p-3 text-xs">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-white">
                    {u.username} (#{u.id})
                  </span>
                  <RolePills user={u} />
                </div>
                <div className="text-[11px] text-slate-400">
                  Primary: {u.primary_tracker} {u.discord ? `· Discord: ${u.discord.username}` : ""}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  defaultValue=""
                  onChange={(e) => {
                    if (e.target.value) void handleChangeRole(u.id, e.target.value);
                    e.target.value = "";
                  }}
                  className="rounded-lg border border-white/15 bg-slate-900 px-2 py-1 text-[11px] text-slate-200"
                >
                  <option value="" disabled>
                    Change Role...
                  </option>
                  <option value="user">user</option>
                  <option value="moderator">moderator</option>
                  <option value="admin">admin</option>
                  {isOwnerOrSuper && <option value="super_admin">super_admin</option>}
                </select>
                <button
                  type="button"
                  onClick={() => handleAdjustPoints(u)}
                  className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-200 hover:bg-amber-500/20"
                >
                  Points
                </button>
                <button
                  type="button"
                  onClick={() => handleBanToggle(u)}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] ${
                    u.restrictions.banned === 1
                      ? "bg-emerald-600/80 text-white"
                      : "border border-rose-500/35 bg-rose-500/15 text-rose-200"
                  }`}
                >
                  <Ban className="h-3 w-3" /> {u.restrictions.banned === 1 ? "Unban" : "Ban"}
                </button>
              </div>
            </div>
          ))}
        </div>
      </Card>

      {/* Discord Servers + Announcements */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card
          title="Connected Discord Servers"
          subtitle="Toggle logging or sync global slash commands"
          action={
            isOwnerOrSuper && (
              <button
                type="button"
                onClick={handleSyncCommands}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
              >
                <Bot className="h-3.5 w-3.5" /> Sync Bot Commands
              </button>
            )
          }
        >
          <div className="max-h-72 space-y-2.5 overflow-y-auto pr-1 text-xs">
            {discordServers.length === 0 ? (
              <p className="text-slate-400">No Discord guilds configured yet.</p>
            ) : (
              discordServers.map((s) => (
                <div key={s.guild_id} className="flex items-center justify-between rounded-xl border border-white/10 bg-slate-950/60 p-3">
                  <div>
                    <div className="font-semibold text-white">{s.guild_name || `Guild ${s.guild_id}`}</div>
                    <div className="text-[11px] text-slate-400">
                      ID: {s.guild_id} · App #{s.client_id ?? "Global"}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleToggleDiscordServer(s)}
                    className={`rounded-lg px-3 py-1 text-[11px] font-medium ${
                      s.enabled === 1 ? "bg-emerald-500/20 text-emerald-200" : "bg-slate-800 text-slate-400"
                    }`}
                  >
                    {s.enabled === 1 ? "Enabled" : "Disabled"}
                  </button>
                </div>
              ))
            )}
          </div>
        </Card>

        <Card title="Global Announcements" subtitle={`${announcements.length} announcement(s)`}>
          <form onSubmit={handleCreateAnnouncement} className="space-y-2.5">
            <InputField label="Title" value={annTitle} onChange={setAnnTitle} required />
            <InputField label="Summary" value={annShort} onChange={setAnnShort} required />
            <textarea
              rows={2}
              value={annFull}
              onChange={(e) => setAnnFull(e.target.value)}
              placeholder="Full announcement body..."
              className="w-full rounded-xl border border-white/10 bg-slate-950/75 px-3 py-2 text-xs text-white"
            />
            <button type="submit" className="inline-flex items-center gap-2 rounded-xl bg-purple-600 px-4 py-2 text-xs font-semibold text-white hover:bg-purple-500">
              <Megaphone className="h-3.5 w-3.5" /> Publish Global Announcement
            </button>
          </form>
        </Card>
      </div>

      {/* Owner / Super Admin Controls */}
      {isOwnerOrSuper && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card
            title="Runtime System Settings (Owner)"
            subtitle="Live configuration JSON persisted in system_settings"
            action={
              <span className="inline-flex items-center gap-1 text-xs text-amber-300">
                <ShieldCheck className="h-3.5 w-3.5" /> Owner / Super Admin
              </span>
            }
          >
            <form onSubmit={handleSaveSettings} className="space-y-3">
              <textarea
                rows={10}
                value={settingsJson}
                onChange={(e) => setSettingsJson(e.target.value)}
                className="w-full rounded-xl border border-white/10 bg-slate-950 p-3 font-mono text-xs text-emerald-200"
              />
              <button type="submit" className="inline-flex items-center gap-2 rounded-xl bg-amber-600 px-4 py-2 text-sm font-medium text-white hover:bg-amber-500">
                <Save className="h-4 w-4" /> Save Settings & Refresh Cache
              </button>
            </form>
          </Card>

          <Card title="Cross-Tracker Mappings & Backup" subtitle="Unify anime/manga threads and export CSV backups">
            <form onSubmit={handleSaveMediaMapping} className="space-y-3">
              <div className="grid gap-2.5 sm:grid-cols-2">
                <InputField label="Media Type (ANIME/MANGA)" value={mapType} onChange={setMapType} />
                <InputField label="AniList ID" value={mapAL} onChange={setMapAL} />
                <InputField label="MAL ID" value={mapMAL} onChange={setMapMAL} />
                <InputField label="SIMKL ID" value={mapSimkl} onChange={setMapSimkl} />
              </div>
              <button type="submit" className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500">
                <Activity className="h-3.5 w-3.5" /> Save Media Mapping
              </button>
            </form>

            <div className="mt-6 border-t border-white/10 pt-4">
              <button
                type="button"
                onClick={handleDownloadBackup}
                className="inline-flex items-center gap-2 rounded-xl border border-white/15 bg-white/5 px-4 py-2.5 text-sm font-medium text-white hover:bg-white/10"
              >
                <Download className="h-4 w-4" /> Download Full Comments CSV Backup
              </button>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
