"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Award,
  Bell,
  CheckCheck,
  ExternalLink,
  Link2,
  MessageSquare,
  Send,
  ShieldAlert,
  Sparkles,
  Unlink,
} from "lucide-react";
import { ApiError, apiFetch, startOAuthFlow } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import { BannerMessage, Card, InputField } from "@/components/UI";
import type {
  AccessRequest,
  CommentItem,
  CustomizationItem,
  Customizations,
  NotificationItem,
  PointsSummary,
  UserProfile,
} from "@/lib/types";

const CUSTOM_TYPES = [
  { id: "all", label: "All" },
  { id: "decoration", label: "Decorations" },
  { id: "banner", label: "Banners" },
  { id: "nameplate", label: "Nameplates" },
  { id: "effect", label: "Effects" },
] as const;

export function UserWorkspace() {
  const { user, setUserDirect } = useAuth();
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [points, setPoints] = useState<PointsSummary | null>(null);
  const [catalog, setCatalog] = useState<CustomizationItem[]>([]);
  const [customFilter, setCustomFilter] = useState<string>("all");
  const [customSearch, setCustomSearch] = useState("");
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [requests, setRequests] = useState<AccessRequest[]>([]);

  // Discord manual ID link form
  const [discordIdInput, setDiscordIdInput] = useState("");
  const [discordNameInput, setDiscordNameInput] = useState("");
  const [linkingDiscord, setLinkingDiscord] = useState(false);

  // Manual tracker token link form
  const [linkTracker, setLinkTracker] = useState<"anilist" | "mal" | "simkl">("mal");
  const [linkToken, setLinkToken] = useState("");

  // App request form
  const [appName, setAppName] = useState("");
  const [appPlatform, setAppPlatform] = useState("android");
  const [appWebsite, setAppWebsite] = useState("");
  const [appDiscordServer, setAppDiscordServer] = useState("");
  const [appReason, setAppReason] = useState("");

  // Role request form
  const [reqRole, setReqRole] = useState("moderator");
  const [roleReason, setRoleReason] = useState("");
  const [roleExperience, setRoleExperience] = useState("");

  const loadData = useCallback(async () => {
    if (!user) return;
    const [ptsRes, catRes, notifRes, commRes, reqRes] = await Promise.allSettled([
      apiFetch<{ data?: PointsSummary }>(`/v1/users/${user.id}/points`),
      apiFetch<{ items?: CustomizationItem[] }>("/v1/customizations?limit=250"),
      apiFetch<{ notifications?: NotificationItem[]; unread_count?: number }>("/v1/notifications?limit=20"),
      apiFetch<{ comments?: CommentItem[] }>(`/v1/users/${user.id}/comments?limit=10`),
      apiFetch<{ requests?: AccessRequest[] }>("/v1/requests/me"),
    ]);

    if (ptsRes.status === "fulfilled" && ptsRes.value.data) {
      setPoints(ptsRes.value.data);
    }
    if (catRes.status === "fulfilled") {
      setCatalog(catRes.value.items || []);
    }
    if (notifRes.status === "fulfilled") {
      setNotifications(notifRes.value.notifications || []);
      setUnreadCount(Number(notifRes.value.unread_count ?? 0));
    }
    if (commRes.status === "fulfilled") {
      setComments(commRes.value.comments || []);
    }
    if (reqRes.status === "fulfilled") {
      setRequests(reqRes.value.requests || []);
    }
  }, [user]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const filteredCatalog = useMemo(() => {
    const q = customSearch.trim().toLowerCase();
    return catalog.filter((it) => {
      if (customFilter !== "all" && it.type !== customFilter) return false;
      if (q && !it.title.toLowerCase().includes(q) && !it.category.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [catalog, customFilter, customSearch]);

  if (!user) return null;

  const trackers = ["anilist", "mal", "simkl"] as const;

  const handleUnlinkTracker = async (t: string) => {
    setNotice(null);
    try {
      const res = await apiFetch<{ user: UserProfile }>(`/v1/auth/link/${t}`, { method: "DELETE" });
      setUserDirect(res.user);
      setNotice({ type: "success", text: `Unlinked ${t.toUpperCase()} account.` });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to unlink tracker" });
    }
  };

  const handleLinkTokenSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    try {
      const res = await apiFetch<{ user: UserProfile }>("/v1/auth/link", {
        method: "POST",
        body: JSON.stringify({ tracker: linkTracker, access_token: linkToken.trim() }),
      });
      setUserDirect(res.user);
      setLinkToken("");
      setNotice({ type: "success", text: `Linked ${linkTracker.toUpperCase()} account!` });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to link tracker" });
    }
  };

  const handleLinkDiscordID = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    setLinkingDiscord(true);
    try {
      const res = await apiFetch<{ user: UserProfile }>("/v1/auth/link/discord", {
        method: "POST",
        body: JSON.stringify({
          discord_user_id: discordIdInput.trim(),
          username: discordNameInput.trim(),
        }),
      });
      setUserDirect(res.user);
      setDiscordIdInput("");
      setDiscordNameInput("");
      setNotice({ type: "success", text: "Discord linked and enriched via Commentum bot!" });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to link Discord" });
    } finally {
      setLinkingDiscord(false);
    }
  };

  const handleUnlinkDiscord = async () => {
    setNotice(null);
    try {
      const res = await apiFetch<{ user: UserProfile }>("/v1/auth/link/discord", { method: "DELETE" });
      setUserDirect(res.user);
      setNotice({ type: "success", text: "Discord account unlinked." });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to unlink Discord" });
    }
  };

  const handleEquipCustomization = async (item: CustomizationItem) => {
    setNotice(null);
    try {
      try {
        await apiFetch(`/v1/customizations/${encodeURIComponent(item.id)}/unlock`, { method: "POST" });
      } catch (unlockErr) {
        if (!(unlockErr instanceof ApiError && unlockErr.message.toLowerCase().includes("already"))) {
          throw unlockErr;
        }
      }

      const fieldMap: Record<string, keyof Customizations> = {
        decoration: "avatar_decoration",
        banner: "banner_theme",
        nameplate: "nameplate_theme",
        effect: "profile_effect_url",
      };
      const field = fieldMap[item.type] || "avatar_decoration";
      const val = item.url || item.id;
      const res = await apiFetch<{ customizations: Customizations }>("/v1/users/me/customizations", {
        method: "PATCH",
        body: JSON.stringify({ [field]: val }),
      });
      if (res.customizations) {
        setUserDirect({ ...user, customizations: res.customizations });
      }
      setNotice({ type: "success", text: `Equipped "${item.title}"!` });
      void loadData();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Customization update failed" });
    }
  };

  const handleMarkAllRead = async () => {
    try {
      await apiFetch("/v1/notifications/read-all", { method: "POST" });
      setNotifications((prev) => prev.map((n) => ({ ...n, is_read: 1 })));
      setUnreadCount(0);
    } catch {
      // ignore
    }
  };

  const handleSubmitAppRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    try {
      await apiFetch("/v1/requests/app", {
        method: "POST",
        body: JSON.stringify({
          name: appName.trim(),
          platform: appPlatform,
          website_url: appWebsite.trim(),
          discord_server_id: appDiscordServer.trim(),
          reason: appReason.trim(),
        }),
      });
      setAppName("");
      setAppWebsite("");
      setAppDiscordServer("");
      setAppReason("");
      setNotice({ type: "success", text: "App API key request submitted! Admins will review it shortly." });
      void loadData();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to submit app request" });
    }
  };

  const handleSubmitRoleRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    try {
      await apiFetch("/v1/requests/role", {
        method: "POST",
        body: JSON.stringify({
          requested_role: reqRole,
          reason: roleReason.trim(),
          experience: roleExperience.trim(),
        }),
      });
      setRoleReason("");
      setRoleExperience("");
      setNotice({ type: "success", text: "Role access request submitted!" });
      void loadData();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to submit role request" });
    }
  };

  return (
    <div className="space-y-6">
      {notice && <BannerMessage type={notice.type} message={notice.text} onClose={() => setNotice(null)} />}

      {/* Top summary cards */}
      <div className="grid gap-4 md:grid-cols-3">
        <Card title="Commentum Account" subtitle={`User ID #${user.id} · Primary: ${user.primary_tracker.toUpperCase()}`}>
          <div className="flex items-center gap-3.5">
            {user.avatar_url ? (
              <img src={user.avatar_url} alt={user.username} className="h-14 w-14 rounded-2xl object-cover border border-white/10" />
            ) : (
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-500/20 text-lg font-bold text-indigo-200">
                {user.username.slice(0, 2).toUpperCase()}
              </div>
            )}
            <div className="space-y-1">
              <div className="text-base font-semibold text-white">{user.username}</div>
              <div className="text-xs text-slate-400">
                Warnings: {user.restrictions.warnings_count} · {user.restrictions.muted ? "Muted" : "Active"}
              </div>
              {points?.badges && points.badges.length > 0 && (
                <div className="flex flex-wrap gap-1 pt-0.5">
                  {points.badges.map((b) => (
                    <span
                      key={b.id}
                      title={b.description || b.name}
                      className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] text-slate-200"
                    >
                      {b.icon_url && <img src={b.icon_url} alt={b.name} className="h-3 w-3" />}
                      {b.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </Card>

        <Card
          title="Points & Tier"
          subtitle={points ? `Rank #${points.rank} · Longest streak: ${points.longest_streak}d` : "Earned from comments and engagement"}
        >
          <div className="flex items-end justify-between">
            <div>
              <div className="flex items-baseline gap-2">
                <span className="text-3xl font-bold text-amber-300">
                  {points ? points.display_points || points.points.toLocaleString() : "—"}
                </span>
                {points?.is_infinite === 1 && (
                  <span className="text-xs text-slate-400">({points.real_points.toLocaleString()} real pts)</span>
                )}
              </div>
              <div className="mt-1 text-xs capitalize text-slate-300">
                {points ? `Tier: ${points.tier}` : "Loading..."}
              </div>
              {points?.breakdown && (
                <div className="mt-1.5 text-[11px] text-slate-400">
                  Comments +{points.breakdown.from_comments ?? 0} · Replies +{points.breakdown.from_replies ?? 0} · Votes +{points.breakdown.from_upvotes_received ?? 0} · Ads +{points.breakdown.from_ads ?? 0}
                </div>
              )}
            </div>
            <Award className="h-9 w-9 shrink-0 text-amber-400/60" />
          </div>
        </Card>

        <Card
          title="Notifications"
          subtitle={`${unreadCount} unread`}
          action={
            notifications.length > 0 && (
              <button
                type="button"
                onClick={handleMarkAllRead}
                className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-slate-300 hover:bg-white/10"
              >
                <CheckCheck className="h-3.5 w-3.5" /> Read all
              </button>
            )
          }
        >
          <div className="max-h-24 space-y-1.5 overflow-y-auto pr-1">
            {notifications.length === 0 ? (
              <p className="text-xs text-slate-400">No notifications yet.</p>
            ) : (
              notifications.slice(0, 6).map((n) => (
                <div key={n.id} className="flex items-start gap-2 text-xs">
                  <Bell className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${n.is_read === 0 ? "text-indigo-400" : "text-slate-500"}`} />
                  <span className={n.is_read === 0 ? "text-white" : "text-slate-400"}>{n.title}</span>
                </div>
              ))
            )}
          </div>
        </Card>
      </div>

      {/* Connected Accounts & Discord */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Connected Tracker Accounts" subtitle="All trackers resolve to this single Commentum identity">
          <div className="space-y-3">
            {trackers.map((t) => {
              const linked = user.linked_accounts?.[t];
              return (
                <div key={t} className="flex items-center justify-between rounded-xl border border-white/10 bg-slate-950/60 px-3.5 py-2.5">
                  <div>
                    <div className="flex items-center gap-2 text-sm font-medium text-white">
                      <span className="uppercase">{t}</span>
                      {linked?.is_primary === 1 && (
                        <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] text-indigo-300">Primary</span>
                      )}
                    </div>
                    {linked ? (
                      <div className="text-xs text-slate-400">
                        {linked.username} · ID {linked.tracker_user_id}
                      </div>
                    ) : (
                      <div className="text-xs text-slate-500">Not connected</div>
                    )}
                  </div>
                  {linked ? (
                    linked.is_primary === 0 && (
                      <button
                        type="button"
                        onClick={() => handleUnlinkTracker(t)}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs text-rose-300 hover:bg-rose-500/20"
                      >
                        <Unlink className="h-3 w-3" /> Unlink
                      </button>
                    )
                  ) : (
                    <button
                      type="button"
                      onClick={() => startOAuthFlow(t)}
                      className="inline-flex items-center gap-1 rounded-lg bg-indigo-600/80 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
                    >
                      <Link2 className="h-3.5 w-3.5" /> Connect OAuth
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          <form onSubmit={handleLinkTokenSubmit} className="mt-4 space-y-2 rounded-xl border border-white/10 bg-slate-950/40 p-3">
            <div className="text-xs font-medium text-slate-300">Or link using a tracker access token</div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <select
                value={linkTracker}
                onChange={(e) => setLinkTracker(e.target.value as "anilist" | "mal" | "simkl")}
                className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                <option value="anilist">AniList</option>
                <option value="mal">MAL</option>
                <option value="simkl">SIMKL</option>
              </select>
              <input
                type="password"
                value={linkToken}
                onChange={(e) => setLinkToken(e.target.value)}
                placeholder="Paste tracker token"
                className="flex-1 rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
              />
              <button
                type="submit"
                disabled={!linkToken.trim()}
                className="rounded-xl bg-white/10 px-3 py-2 text-xs font-medium text-white hover:bg-white/20 disabled:opacity-40"
              >
                Link
              </button>
            </div>
          </form>
        </Card>

        <Card title="Discord Account Link" subtitle="Connect Discord via OAuth or enter your Discord User ID">
          {user.discord ? (
            <div className="space-y-4">
              <div className="flex items-center justify-between rounded-xl border border-indigo-400/30 bg-indigo-500/10 p-3.5">
                <div className="flex items-center gap-3">
                  {user.discord.avatar_url && (
                    <img src={user.discord.avatar_url} alt={user.discord.username} className="h-11 w-11 rounded-full object-cover" />
                  )}
                  <div>
                    <div className="font-semibold text-white">{user.discord.username}</div>
                    <div className="text-xs text-indigo-200/80">Discord ID: {user.discord.discord_user_id}</div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleUnlinkDiscord}
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200 hover:bg-rose-500/20"
                >
                  <Unlink className="h-3.5 w-3.5" /> Unlink
                </button>
              </div>
              <p className="text-xs text-slate-400">
                Your Discord account is enriched with Commentum Bot metadata and can sign in directly on this portal.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <button
                type="button"
                onClick={() => startOAuthFlow("discord")}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500"
              >
                <ExternalLink className="h-4 w-4" /> Connect with Discord OAuth
              </button>

              <form onSubmit={handleLinkDiscordID} className="space-y-3 rounded-xl border border-white/10 bg-slate-950/60 p-3.5">
                <div className="text-xs font-medium text-slate-300">
                  Link by Discord User ID (app-style linking — bot fetches avatar & profile automatically)
                </div>
                <InputField
                  label="Discord User ID"
                  value={discordIdInput}
                  onChange={setDiscordIdInput}
                  placeholder="e.g. 612532963938271232"
                  required
                />
                <InputField
                  label="Discord Username (optional fallback)"
                  value={discordNameInput}
                  onChange={setDiscordNameInput}
                  placeholder="Optional display handle"
                />
                <button
                  type="submit"
                  disabled={linkingDiscord || !discordIdInput.trim()}
                  className="rounded-xl bg-white/10 px-4 py-2 text-xs font-semibold text-white hover:bg-white/20 disabled:opacity-40"
                >
                  {linkingDiscord ? "Linking..." : "Link Discord ID"}
                </button>
              </form>
            </div>
          )}
        </Card>
      </div>

      {/* Customizations & Recent Comments */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card
          title="Customizations Store"
          subtitle={`${catalog.length} catalog items · Unlock and equip`}
          action={
            <input
              value={customSearch}
              onChange={(e) => setCustomSearch(e.target.value)}
              placeholder="Search items..."
              className="rounded-xl border border-white/10 bg-slate-950 px-2.5 py-1 text-xs text-white focus:outline-none"
            />
          }
        >
          <div className="mb-3 flex flex-wrap gap-1.5">
            {CUSTOM_TYPES.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setCustomFilter(t.id)}
                className={`rounded-lg px-2.5 py-1 text-[11px] font-medium ${
                  customFilter === t.id ? "bg-indigo-600 text-white" : "bg-white/5 text-slate-400 hover:text-white"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {filteredCatalog.length === 0 ? (
            <p className="text-xs text-slate-400">No matching customization items.</p>
          ) : (
            <div className="grid max-h-72 gap-2.5 overflow-y-auto pr-1 sm:grid-cols-2">
              {filteredCatalog.slice(0, 24).map((item) => (
                <div key={item.id} className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-slate-950/60 p-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    {item.url && !item.url.endsWith(".webm") && (
                      <img src={item.url} alt={item.title} className="h-9 w-9 shrink-0 rounded-lg object-cover bg-slate-900" />
                    )}
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-white">{item.title}</div>
                      <div className="truncate text-[11px] text-slate-400">
                        {item.type} · {item.points_required === 0 ? "Free" : `${item.points_required} pts`}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleEquipCustomization(item)}
                    className="shrink-0 rounded-lg bg-indigo-500/20 px-2.5 py-1 text-xs font-medium text-indigo-200 hover:bg-indigo-500/30"
                  >
                    <Sparkles className="mr-1 inline h-3 w-3" />
                    Equip
                  </button>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card title="Recent Comments" subtitle="Your latest public comments">
          {comments.length === 0 ? (
            <p className="text-xs text-slate-400">No comments posted yet.</p>
          ) : (
            <div className="max-h-80 space-y-2.5 overflow-y-auto pr-1">
              {comments.map((c) => (
                <div key={c.id} className="rounded-xl border border-white/10 bg-slate-950/60 p-3 text-xs">
                  <div className="mb-1 flex items-center justify-between text-slate-400">
                    <span className="inline-flex items-center gap-1 uppercase">
                      <MessageSquare className="h-3 w-3" /> {c.tracker} · #{c.id}
                    </span>
                    <span>Score: {c.vote_score}</span>
                  </div>
                  <p className="break-words text-slate-200">{c.content}</p>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      {/* Request Forms + My Requests */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Request Developer App API Key" subtitle="Apply to integrate Commentum into your own app or site">
          <form onSubmit={handleSubmitAppRequest} className="space-y-3">
            <InputField label="App Name" value={appName} onChange={setAppName} placeholder="e.g. AnymeX" required />
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-slate-300">Platform</span>
                <select
                  value={appPlatform}
                  onChange={(e) => setAppPlatform(e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-950/75 px-3 py-2 text-sm text-white"
                >
                  <option value="android">Android</option>
                  <option value="ios">iOS</option>
                  <option value="desktop">Desktop</option>
                  <option value="web">Web</option>
                  <option value="bot">Bot</option>
                  <option value="server">Server</option>
                  <option value="other">Other</option>
                </select>
              </label>
              <InputField label="Website / Repo URL" value={appWebsite} onChange={setAppWebsite} placeholder="https://..." />
            </div>
            <InputField
              label="Discord Server ID (optional — auto-sets up logs + Mod role on approval)"
              value={appDiscordServer}
              onChange={setAppDiscordServer}
              placeholder="Right-click server -> Copy Server ID"
            />
            <InputField label="Reason / Usage Notes" value={appReason} onChange={setAppReason} placeholder="Tell admins about your app" required />
            <button type="submit" className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">
              <Send className="h-4 w-4" /> Submit App Request
            </button>
          </form>
        </Card>

        <Card title="Request Staff Role & My Requests" subtitle="Apply for Moderator or view past requests">
          <form onSubmit={handleSubmitRoleRequest} className="space-y-3">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">Requested Role</span>
              <select
                value={reqRole}
                onChange={(e) => setReqRole(e.target.value)}
                className="w-full rounded-xl border border-white/10 bg-slate-950/75 px-3 py-2 text-sm text-white"
              >
                <option value="moderator">Moderator</option>
                <option value="admin">Admin</option>
                <option value="super_admin">Super Admin</option>
              </select>
            </label>
            <InputField label="Reason" value={roleReason} onChange={setRoleReason} placeholder="Why would you like this role?" required />
            <InputField label="Experience (optional)" value={roleExperience} onChange={setRoleExperience} placeholder="Past moderation experience" />
            <button type="submit" className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500">
              <ShieldAlert className="h-4 w-4" /> Submit Role Request
            </button>
          </form>

          <div className="mt-5 border-t border-white/10 pt-4">
            <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">My Requests</div>
            {requests.length === 0 ? (
              <p className="text-xs text-slate-500">No submitted requests.</p>
            ) : (
              <div className="max-h-44 space-y-2 overflow-y-auto pr-1">
                {requests.map((r) => (
                  <div key={r.id} className="flex items-center justify-between rounded-xl border border-white/10 bg-slate-950/60 px-3 py-2 text-xs">
                    <div>
                      <span className="font-semibold text-white">
                        {r.request_type === "client_app" ? r.app_name || "App Request" : `Role: ${r.requested_role}`}
                      </span>
                      <span className="ml-2 text-slate-400">#{r.id}</span>
                    </div>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] font-medium uppercase ${
                        r.status === "approved"
                          ? "bg-emerald-500/20 text-emerald-300"
                          : r.status === "rejected"
                            ? "bg-rose-500/20 text-rose-300"
                            : "bg-amber-500/20 text-amber-300"
                      }`}
                    >
                      {r.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </Card>
      </div>
    </div>
  );
}
