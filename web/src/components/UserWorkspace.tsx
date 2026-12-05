"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Award,
  Bell,
  Bookmark,
  BookmarkCheck,
  CheckCheck,
  Edit3,
  ExternalLink,
  Link2,
  Megaphone,
  MessageSquare,
  PackageCheck,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  Trophy,
  Unlink,
  X,
} from "lucide-react";
import { ApiError, apiFetch, startOAuthFlow } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import {
  BannerMessage,
  Card,
  InputField,
  PageHeader,
  PaginationBar,
  RolePills,
} from "@/components/UI";
import type {
  AccessRequest,
  AnnouncementItem,
  CommentItem,
  CustomizationItem,
  Customizations,
  LeaderboardEntry,
  NotificationItem,
  NotificationPreferences,
  PointsSummary,
  UserProfile,
} from "@/lib/types";

export type UserSection =
  | "overview"
  | "comments"
  | "notifications"
  | "customizations"
  | "leaderboard"
  | "announcements"
  | "requests";

const CUSTOM_TYPES = [
  { id: "all", label: "All Types" },
  { id: "decoration", label: "Decorations" },
  { id: "banner", label: "Banners" },
  { id: "nameplate", label: "Nameplates" },
  { id: "effect", label: "Effects" },
] as const;

type RawNotifType = string | { type?: string };

function isVideoMedia(url?: string | null): boolean {
  if (!url) return false;
  const clean = url.split("?")[0].toLowerCase();
  return clean.endsWith(".webm") || clean.endsWith(".mp4");
}

function MediaThumb({
  url,
  alt,
  className,
}: {
  url: string;
  alt: string;
  className: string;
}) {
  if (isVideoMedia(url)) {
    return <video src={url} autoPlay loop muted playsInline className={className} />;
  }
  return <img src={url} alt={alt} className={className} />;
}

export function UserWorkspace({ section }: { section: UserSection }) {
  const { user, setUserDirect } = useAuth();
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Overview state
  const [points, setPoints] = useState<PointsSummary | null>(null);
  const [discordIdInput, setDiscordIdInput] = useState("");
  const [discordNameInput, setDiscordNameInput] = useState("");
  const [linkingDiscord, setLinkingDiscord] = useState(false);
  const [linkTracker, setLinkTracker] = useState<"anilist" | "mal" | "simkl">("mal");
  const [linkToken, setLinkToken] = useState("");

  // My Comments state
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [commentsTotal, setCommentsTotal] = useState(0);
  const [commentsPage, setCommentsPage] = useState(1);
  const [commentsLimit, setCommentsLimit] = useState(20);
  const [commentSearch, setCommentSearch] = useState("");
  const [commentTracker, setCommentTracker] = useState("");
  const [includeDeletedComments, setIncludeDeletedComments] = useState(true);
  const [editingCommentId, setEditingCommentId] = useState<number | null>(null);
  const [editingCommentText, setEditingCommentText] = useState("");

  // Notifications & Preferences state
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [notifTotal, setNotifTotal] = useState(0);
  const [unreadCount, setUnreadCount] = useState(0);
  const [notifPage, setNotifPage] = useState(1);
  const [notifLimit, setNotifLimit] = useState(20);
  const [notifUnreadFilter, setNotifUnreadFilter] = useState<"" | "true" | "false">("");
  const [notifTypeFilter, setNotifTypeFilter] = useState("");
  const [availableNotifTypes, setAvailableNotifTypes] = useState<string[]>([]);
  const [prefs, setPrefs] = useState<NotificationPreferences | null>(null);

  // Customizations state
  const [catalog, setCatalog] = useState<CustomizationItem[]>([]);
  const [unlockedIds, setUnlockedIds] = useState<string[]>([]);
  const [watchlistIds, setWatchlistIds] = useState<string[]>([]);
  const [customViewMode, setCustomViewMode] = useState<"store" | "owned" | "watchlist">("store");
  const [customTypeFilter, setCustomTypeFilter] = useState("all");
  const [customCategoryFilter, setCustomCategoryFilter] = useState("all");
  const [customPriceFilter, setCustomPriceFilter] = useState<"all" | "free" | "paid">("all");
  const [customSearch, setCustomSearch] = useState("");
  const [customPage, setCustomPage] = useState(1);
  const [customLimit, setCustomLimit] = useState(24);

  // Leaderboard state
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [lbTotal, setLbTotal] = useState(0);
  const [lbPage, setLbPage] = useState(1);
  const [lbLimit, setLbLimit] = useState(20);
  const [pointsConfig, setPointsConfig] = useState<Record<string, unknown> | null>(null);

  // Announcements state
  const [announcements, setAnnouncements] = useState<AnnouncementItem[]>([]);
  const [annTotal, setAnnTotal] = useState(0);
  const [annPage, setAnnPage] = useState(1);
  const [annLimit, setAnnLimit] = useState(20);
  const [annCategory, setAnnCategory] = useState("");
  const [annSearch, setAnnSearch] = useState("");

  // Requests state
  const [requests, setRequests] = useState<AccessRequest[]>([]);
  const [reqStatusFilter, setReqStatusFilter] = useState("all");
  const [reqTypeFilter, setReqTypeFilter] = useState("all");
  const [appName, setAppName] = useState("");
  const [appPlatform, setAppPlatform] = useState("android");
  const [appWebsite, setAppWebsite] = useState("");
  const [appDiscordServer, setAppDiscordServer] = useState("");
  const [appReason, setAppReason] = useState("");
  const [reqRole, setReqRole] = useState("moderator");
  const [roleReason, setRoleReason] = useState("");
  const [roleExperience, setRoleExperience] = useState("");

  // Overview loader
  const loadOverview = useCallback(async () => {
    if (!user) return;
    const [pRes, cRes] = await Promise.allSettled([
      apiFetch<{ data?: PointsSummary }>(`/v1/users/${user.id}/points`),
      apiFetch<{ items?: CustomizationItem[] }>("/v1/customizations?limit=2000"),
    ]);
    if (pRes.status === "fulfilled" && pRes.value.data) {
      setPoints(pRes.value.data);
    }
    if (cRes.status === "fulfilled" && cRes.value.items) {
      setCatalog(cRes.value.items);
    }
  }, [user]);

  // Comments loader
  const loadComments = useCallback(async () => {
    if (!user) return;
    const qs = new URLSearchParams({
      page: String(commentsPage),
      limit: String(commentsLimit),
      include_deleted: includeDeletedComments ? "true" : "false",
    });
    if (commentTracker) qs.set("tracker", commentTracker);
    if (commentSearch.trim()) qs.set("q", commentSearch.trim());
    try {
      const res = await apiFetch<{ comments: CommentItem[]; total: number }>(
        `/v1/users/${user.id}/comments?${qs.toString()}`
      );
      setComments(res.comments || []);
      setCommentsTotal(res.total || 0);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load comments" });
    }
  }, [user, commentsPage, commentsLimit, includeDeletedComments, commentTracker, commentSearch]);

  // Notifications & Preferences loader
  const loadNotifications = useCallback(async () => {
    const qs = new URLSearchParams({
      page: String(notifPage),
      limit: String(notifLimit),
    });
    if (notifUnreadFilter) qs.set("unread", notifUnreadFilter);
    if (notifTypeFilter) qs.set("type", notifTypeFilter);

    const [nRes, pRes] = await Promise.allSettled([
      apiFetch<{
        notifications: NotificationItem[];
        total: number;
        unread_count: number;
        available_types?: RawNotifType[];
      }>(`/v1/notifications?${qs.toString()}`),
      apiFetch<{ preferences: NotificationPreferences }>("/v1/notifications/preferences"),
    ]);

    if (nRes.status === "fulfilled") {
      setNotifications(nRes.value.notifications || []);
      setNotifTotal(nRes.value.total || 0);
      setUnreadCount(Number(nRes.value.unread_count ?? 0));
      if (Array.isArray(nRes.value.available_types)) {
        const normalized = nRes.value.available_types
          .map((t) => (typeof t === "string" ? t : t?.type || ""))
          .filter(Boolean);
        setAvailableNotifTypes(Array.from(new Set(normalized)));
      }
    }
    if (pRes.status === "fulfilled" && pRes.value.preferences) {
      setPrefs(pRes.value.preferences);
    }
  }, [notifPage, notifLimit, notifUnreadFilter, notifTypeFilter]);

  // Customizations loader
  const loadCustomizations = useCallback(async () => {
    try {
      const res = await apiFetch<{
        items: CustomizationItem[];
        unlocked_ids?: string[];
        watchlist_ids?: string[];
      }>("/v1/customizations?limit=2000");
      setCatalog(res.items || []);
      setUnlockedIds(res.unlocked_ids || user?.unlocked_customizations || []);
      setWatchlistIds(res.watchlist_ids || user?.watchlist_customizations || []);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load customizations" });
    }
  }, [user?.unlocked_customizations, user?.watchlist_customizations]);

  // Leaderboard loader
  const loadLeaderboard = useCallback(async () => {
    const [lRes, cRes] = await Promise.allSettled([
      apiFetch<{ leaderboard: LeaderboardEntry[]; total: number }>(
        `/v1/points/leaderboard?page=${lbPage}&limit=${lbLimit}`
      ),
      apiFetch<{ config: Record<string, unknown> }>("/v1/points/config"),
    ]);
    if (lRes.status === "fulfilled") {
      setLeaderboard(lRes.value.leaderboard || []);
      setLbTotal(lRes.value.total || 0);
    }
    if (cRes.status === "fulfilled") {
      setPointsConfig(cRes.value.config || null);
    }
  }, [lbPage, lbLimit]);

  // Announcements loader
  const loadAnnouncements = useCallback(async () => {
    const qs = new URLSearchParams({
      page: String(annPage),
      limit: String(annLimit),
    });
    if (annCategory) qs.set("category", annCategory);
    try {
      const res = await apiFetch<{ announcements: AnnouncementItem[]; total: number }>(
        `/v1/announcements?${qs.toString()}`
      );
      setAnnouncements(res.announcements || []);
      setAnnTotal(res.total || 0);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load announcements" });
    }
  }, [annPage, annLimit, annCategory]);

  // Requests loader
  const loadRequests = useCallback(async () => {
    try {
      const res = await apiFetch<{ requests: AccessRequest[] }>("/v1/requests/me");
      setRequests(res.requests || []);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load requests" });
    }
  }, []);

  useEffect(() => {
    if (!user) return;
    if (section === "overview") void loadOverview();
    if (section === "comments") void loadComments();
    if (section === "notifications") void loadNotifications();
    if (section === "customizations") void loadCustomizations();
    if (section === "leaderboard") void loadLeaderboard();
    if (section === "announcements") void loadAnnouncements();
    if (section === "requests") void loadRequests();
  }, [
    user,
    section,
    loadOverview,
    loadComments,
    loadNotifications,
    loadCustomizations,
    loadLeaderboard,
    loadAnnouncements,
    loadRequests,
  ]);

  const unlockedSet = useMemo(() => new Set(unlockedIds), [unlockedIds]);
  const watchlistSet = useMemo(() => new Set(watchlistIds), [watchlistIds]);

  const viewBaseCatalog = useMemo(() => {
    if (customViewMode === "owned") {
      return catalog.filter((it) => unlockedSet.has(it.id));
    }
    if (customViewMode === "watchlist") {
      return catalog.filter((it) => watchlistSet.has(it.id));
    }
    return catalog;
  }, [catalog, customViewMode, unlockedSet, watchlistSet]);

  const viewTypeCounts = useMemo(() => {
    const counts: Record<string, number> = { all: viewBaseCatalog.length };
    for (const it of viewBaseCatalog) {
      counts[it.type] = (counts[it.type] || 0) + 1;
    }
    return counts;
  }, [viewBaseCatalog]);

  const customCategories = useMemo(() => {
    const set = new Set<string>();
    for (const it of viewBaseCatalog) {
      if (it.category) set.add(it.category);
    }
    return Array.from(set).sort();
  }, [viewBaseCatalog]);

  const filteredCatalog = useMemo(() => {
    const q = customSearch.trim().toLowerCase();
    return viewBaseCatalog.filter((it) => {
      if (customTypeFilter !== "all" && it.type !== customTypeFilter) return false;
      if (customCategoryFilter !== "all" && it.category !== customCategoryFilter) return false;
      if (customPriceFilter === "free" && it.points_required > 0) return false;
      if (customPriceFilter === "paid" && it.points_required === 0) return false;
      if (q && !it.title.toLowerCase().includes(q) && !it.category.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [viewBaseCatalog, customTypeFilter, customCategoryFilter, customPriceFilter, customSearch]);

  const pagedCatalog = useMemo(() => {
    const start = (customPage - 1) * customLimit;
    return filteredCatalog.slice(start, start + customLimit);
  }, [filteredCatalog, customPage, customLimit]);

  const filteredRequests = useMemo(() => {
    return requests.filter((r) => {
      if (reqStatusFilter !== "all" && r.status !== reqStatusFilter) return false;
      if (reqTypeFilter !== "all" && r.request_type !== reqTypeFilter) return false;
      return true;
    });
  }, [requests, reqStatusFilter, reqTypeFilter]);

  const filteredAnnouncements = useMemo(() => {
    const q = annSearch.trim().toLowerCase();
    if (!q) return announcements;
    return announcements.filter(
      (a) =>
        a.title.toLowerCase().includes(q) ||
        a.short_description.toLowerCase().includes(q) ||
        (a.full_content || "").toLowerCase().includes(q)
    );
  }, [announcements, annSearch]);

  if (!user) return null;

  const trackers = ["anilist", "mal", "simkl"] as const;

  // Actions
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

  const handleSaveCommentEdit = async (id: number) => {
    setNotice(null);
    try {
      await apiFetch(`/v1/comments/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ content: editingCommentText.trim() }),
      });
      setEditingCommentId(null);
      setNotice({ type: "success", text: `Updated comment #${id}.` });
      void loadComments();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to edit comment" });
    }
  };

  const handleDeleteOwnComment = async (id: number) => {
    if (!window.confirm(`Delete comment #${id}?`)) return;
    setNotice(null);
    try {
      await apiFetch(`/v1/comments/${id}`, { method: "DELETE" });
      setNotice({ type: "success", text: `Deleted comment #${id}.` });
      void loadComments();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to delete comment" });
    }
  };

  const handleMarkNotifRead = async (id: number) => {
    try {
      await apiFetch(`/v1/notifications/${id}/read`, { method: "POST" });
      setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, is_read: 1 } : n)));
      setUnreadCount((c) => Math.max(0, c - 1));
    } catch {
      // ignore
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

  const handleTogglePref = async (key: keyof NotificationPreferences) => {
    if (!prefs) return;
    const nextVal = !prefs[key];
    try {
      const res = await apiFetch<{ preferences: NotificationPreferences }>("/v1/notifications/preferences", {
        method: "PATCH",
        body: JSON.stringify({ [key]: nextVal }),
      });
      if (res.preferences) setPrefs(res.preferences);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to update preference" });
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
      const nextUnlocked = unlockedIds.includes(item.id) ? unlockedIds : [item.id, ...unlockedIds];
      const nextWatchlist = watchlistIds.filter((id) => id !== item.id);
      setUnlockedIds(nextUnlocked);
      setWatchlistIds(nextWatchlist);
      if (res.customizations) {
        setUserDirect({
          ...user,
          customizations: res.customizations,
          unlocked_customizations: nextUnlocked,
          watchlist_customizations: nextWatchlist,
        });
      }
      setNotice({ type: "success", text: `Equipped "${item.title}"!` });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Customization update failed" });
    }
  };

  const handleToggleWatchlist = async (item: CustomizationItem) => {
    setNotice(null);
    const isSaved = watchlistSet.has(item.id);
    try {
      await apiFetch(`/v1/customizations/${encodeURIComponent(item.id)}/watchlist`, {
        method: isSaved ? "DELETE" : "POST",
      });
      const nextWatchlist = isSaved
        ? watchlistIds.filter((id) => id !== item.id)
        : [item.id, ...watchlistIds];
      setWatchlistIds(nextWatchlist);
      setUserDirect({
        ...user,
        watchlist_customizations: nextWatchlist,
      });
      setNotice({
        type: "success",
        text: isSaved
          ? `Removed "${item.title}" from your watchlist.`
          : `Saved "${item.title}" (${item.type}) to your watchlist!`,
      });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Watchlist update failed" });
    }
  };

  const handleUnequipSlot = async (field: keyof Customizations, label: string) => {
    setNotice(null);
    try {
      const res = await apiFetch<{ customizations: Customizations }>("/v1/users/me/customizations", {
        method: "PATCH",
        body: JSON.stringify({ [field]: "" }),
      });
      if (res.customizations) {
        setUserDirect({ ...user, customizations: res.customizations });
      }
      setNotice({ type: "success", text: `Cleared ${label}.` });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to clear slot" });
    }
  };

  const handleMarkAnnouncementRead = async (id: number) => {
    try {
      await apiFetch(`/v1/announcements/${id}/read`, { method: "POST" });
      setAnnouncements((prev) => prev.map((a) => (a.id === id ? { ...a, is_read: 1 } : a)));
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
      void loadRequests();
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
      void loadRequests();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to submit role request" });
    }
  };

  const findEquippedItem = (val?: string | null): CustomizationItem | undefined => {
    if (!val) return undefined;
    return catalog.find((it) => it.url === val || it.id === val);
  };

  return (
    <div className="space-y-6">
      {notice && <BannerMessage type={notice.type} message={notice.text} onClose={() => setNotice(null)} />}

      {section === "overview" && (
        <div className="space-y-6">
          <PageHeader
            title="Account Overview"
            description={`User ID #${user.id} · Primary Tracker: ${user.primary_tracker.toUpperCase()}`}
            actions={<RolePills user={user} />}
          />

          <div className="grid gap-6 lg:grid-cols-2">
            <Card title="Identity & Equipped Style" subtitle="Your unified Commentum profile">
              <div className="relative overflow-hidden rounded-2xl border border-white/10 bg-slate-950/75 p-4">
                {user.customizations.banner_theme && (
                  <div className="absolute inset-0 opacity-30 pointer-events-none">
                    <MediaThumb
                      url={user.customizations.banner_theme}
                      alt="Profile banner"
                      className="h-full w-full object-cover"
                    />
                  </div>
                )}
                <div className="relative z-10 flex flex-wrap items-center gap-4">
                  <div className="relative h-16 w-16 shrink-0">
                    {user.avatar_url ? (
                      <img
                        src={user.avatar_url}
                        alt={user.username}
                        className="h-16 w-16 rounded-2xl border border-white/15 object-cover"
                      />
                    ) : (
                      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-indigo-500/20 text-xl font-bold text-indigo-200">
                        {user.username.slice(0, 2).toUpperCase()}
                      </div>
                    )}
                    {user.customizations.avatar_decoration && (
                      <MediaThumb
                        url={user.customizations.avatar_decoration}
                        alt="Avatar decoration"
                        className="pointer-events-none absolute -inset-2 h-20 w-20 object-contain"
                      />
                    )}
                  </div>
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-lg font-bold text-white">{user.username}</span>
                      <span className="rounded-md bg-white/10 px-2 py-0.5 text-[11px] font-medium text-slate-300">
                        ID #{user.id}
                      </span>
                    </div>
                    <div className="text-xs text-slate-300">
                      Status: {user.restrictions.banned ? "Banned" : user.restrictions.muted ? "Muted" : "Active"} ·
                      Warnings: {user.restrictions.warnings_count}
                    </div>
                    {points?.badges && points.badges.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {points.badges.map((b) => (
                          <span
                            key={b.id}
                            title={b.description || b.name}
                            className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-slate-900/80 px-2 py-0.5 text-[11px] text-slate-200"
                          >
                            {b.icon_url && <img src={b.icon_url} alt={b.name} className="h-3.5 w-3.5" />}
                            {b.name}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div className="mt-4 grid gap-2.5 sm:grid-cols-2 text-xs">
                {(
                  [
                    ["avatar_decoration", "Decoration"],
                    ["banner_theme", "Banner"],
                    ["nameplate_theme", "Nameplate"],
                    ["profile_effect_url", "Effect"],
                  ] as Array<[keyof Customizations, string]>
                ).map(([field, label]) => {
                  const raw = user.customizations[field];
                  const matched = findEquippedItem(raw);
                  return (
                    <div
                      key={field}
                      className="flex items-center gap-2.5 rounded-xl border border-white/10 bg-slate-950/60 px-3 py-2"
                    >
                      {raw && (
                        <MediaThumb
                          url={raw}
                          alt={matched?.title || label}
                          className="h-8 w-8 shrink-0 rounded-lg bg-slate-900 object-cover"
                        />
                      )}
                      <div className="min-w-0">
                        <div className="text-[11px] text-slate-400">{label}</div>
                        <div className="truncate font-medium text-white">
                          {matched?.title || (raw ? "Equipped" : "None")}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </Card>

            <Card
              title="Points, Tier & Breakdown"
              subtitle={
                points
                  ? `${points.rank != null ? `Leaderboard Rank #${points.rank}` : "Staff / Unranked"} · Longest streak: ${points.longest_streak}d`
                  : "Loading..."
              }
            >
              <div className="flex items-center justify-between">
                <div>
                  <div className="flex items-baseline gap-2.5">
                    <span className="text-4xl font-bold text-amber-300">
                      {points ? points.display_points || points.points.toLocaleString() : "—"}
                    </span>
                    {points?.is_infinite === 1 && (
                      <span className="text-xs text-slate-400">({points.real_points.toLocaleString()} real pts)</span>
                    )}
                  </div>
                  <div className="mt-1 text-sm font-medium capitalize text-slate-200">
                    Tier: {points?.tier || "Standard"}
                  </div>
                </div>
                <Award className="h-11 w-11 text-amber-400/60" />
              </div>

              {points?.breakdown && (
                <div className="mt-4 grid grid-cols-2 gap-2 border-t border-white/10 pt-3 text-xs sm:grid-cols-4">
                  <div className="rounded-lg bg-slate-950/60 p-2">
                    <div className="text-slate-400">Comments</div>
                    <div className="font-semibold text-white">+{points.breakdown.from_comments ?? 0}</div>
                  </div>
                  <div className="rounded-lg bg-slate-950/60 p-2">
                    <div className="text-slate-400">Replies</div>
                    <div className="font-semibold text-white">+{points.breakdown.from_replies ?? 0}</div>
                  </div>
                  <div className="rounded-lg bg-slate-950/60 p-2">
                    <div className="text-slate-400">Upvotes</div>
                    <div className="font-semibold text-white">+{points.breakdown.from_upvotes_received ?? 0}</div>
                  </div>
                  <div className="rounded-lg bg-slate-950/60 p-2">
                    <div className="text-slate-400">Spent</div>
                    <div className="font-semibold text-rose-300">-{points.breakdown.points_spent ?? 0}</div>
                  </div>
                </div>
              )}
            </Card>

            <Card title="Connected Tracker Accounts" subtitle="AniList, MyAnimeList, and SIMKL map to this single account">
              <div className="space-y-3">
                {trackers.map((t) => {
                  const linked = user.linked_accounts?.[t];
                  return (
                    <div
                      key={t}
                      className="flex items-center justify-between rounded-xl border border-white/10 bg-slate-950/60 px-3.5 py-2.5"
                    >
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
                  <div className="flex items-center justify-between rounded-xl border border-indigo-400/30 bg-indigo-500/10 p-4">
                    <div className="flex items-center gap-3">
                      {user.discord.avatar_url && (
                        <img
                          src={user.discord.avatar_url}
                          alt={user.discord.username}
                          className="h-12 w-12 rounded-full object-cover"
                        />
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
                      Link by Discord User ID (bot fetches avatar & profile automatically)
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
                      placeholder="Optional handle"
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
        </div>
      )}

      {section === "comments" && (
        <div className="space-y-5">
          <PageHeader
            title="My Comments"
            description="Search, filter, edit, or delete your comments across all trackers"
          />

          <Card>
            <div className="mb-4 flex flex-wrap items-center gap-3">
              <input
                value={commentSearch}
                onChange={(e) => {
                  setCommentSearch(e.target.value);
                  setCommentsPage(1);
                }}
                placeholder="Search comment text..."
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
              <label className="inline-flex items-center gap-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={includeDeletedComments}
                  onChange={(e) => {
                    setIncludeDeletedComments(e.target.checked);
                    setCommentsPage(1);
                  }}
                />
                Include deleted
              </label>
            </div>

            {comments.length === 0 ? (
              <p className="py-6 text-center text-sm text-slate-400">No comments match these filters.</p>
            ) : (
              <div className="space-y-3">
                {comments.map((c) => (
                  <div key={c.id} className="rounded-xl border border-white/10 bg-slate-950/60 p-4 text-xs">
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-slate-400">
                      <div className="flex items-center gap-2">
                        <span className="inline-flex items-center gap-1 rounded bg-white/5 px-2 py-0.5 uppercase text-indigo-300">
                          <MessageSquare className="h-3 w-3" /> {c.tracker}
                        </span>
                        <span>Comment #{c.id}</span>
                        {c.media_ids?.anilist && <span>AniList #{c.media_ids.anilist}</span>}
                        {c.deleted === 1 && <span className="text-rose-400 font-semibold">Deleted</span>}
                      </div>
                      <div className="flex items-center gap-3">
                        <span>Score: {c.vote_score}</span>
                        <span>{new Date(c.created_at).toLocaleString()}</span>
                      </div>
                    </div>

                    {editingCommentId === c.id ? (
                      <div className="space-y-2">
                        <textarea
                          rows={3}
                          value={editingCommentText}
                          onChange={(e) => setEditingCommentText(e.target.value)}
                          className="w-full rounded-xl border border-white/15 bg-slate-900 p-2.5 text-sm text-white"
                        />
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() => handleSaveCommentEdit(c.id)}
                            className="rounded-lg bg-indigo-600 px-3 py-1 text-xs font-medium text-white"
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingCommentId(null)}
                            className="rounded-lg border border-white/10 px-3 py-1 text-xs text-slate-300"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <p className="break-words text-sm text-slate-200">{c.content}</p>
                    )}

                    {c.deleted === 0 && editingCommentId !== c.id && (
                      <div className="mt-3 flex gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingCommentId(c.id);
                            setEditingCommentText(c.content);
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-white/10"
                        >
                          <Edit3 className="h-3 w-3" /> Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteOwnComment(c.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-[11px] text-rose-200 hover:bg-rose-500/20"
                        >
                          <Trash2 className="h-3 w-3" /> Delete
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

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

      {section === "notifications" && (
        <div className="space-y-6">
          <PageHeader
            title="Notifications & Preferences"
            description={`${unreadCount.toLocaleString()} unread across your account`}
            actions={
              <button
                type="button"
                onClick={handleMarkAllRead}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs font-medium text-white hover:bg-white/10"
              >
                <CheckCheck className="h-4 w-4" /> Mark All Read
              </button>
            }
          />

          <div className="grid gap-6 lg:grid-cols-3">
            <Card title="Inbox" subtitle={`${notifTotal.toLocaleString()} matching notifications`} className="lg:col-span-2">
              <div className="mb-4 flex flex-wrap gap-2">
                {(
                  [
                    { val: "", label: "All" },
                    { val: "true", label: "Unread Only" },
                    { val: "false", label: "Read Only" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    onClick={() => {
                      setNotifUnreadFilter(opt.val);
                      setNotifPage(1);
                    }}
                    className={`rounded-xl px-3 py-1.5 text-xs font-medium ${
                      notifUnreadFilter === opt.val ? "bg-indigo-600 text-white" : "bg-white/5 text-slate-300"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
                <select
                  value={notifTypeFilter}
                  onChange={(e) => {
                    setNotifTypeFilter(e.target.value);
                    setNotifPage(1);
                  }}
                  className="rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
                >
                  <option value="">All Notification Types</option>
                  {availableNotifTypes.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-2.5">
                {notifications.length === 0 ? (
                  <p className="py-6 text-center text-sm text-slate-400">No notifications match this filter.</p>
                ) : (
                  notifications.map((n) => (
                    <div
                      key={n.id}
                      className={`flex items-start justify-between gap-3 rounded-xl border p-3.5 text-xs ${
                        n.is_read === 0
                          ? "border-indigo-400/35 bg-indigo-500/10"
                          : "border-white/10 bg-slate-950/60"
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        <Bell className={`mt-0.5 h-4 w-4 shrink-0 ${n.is_read === 0 ? "text-indigo-400" : "text-slate-500"}`} />
                        <div>
                          <div className="font-semibold text-white">{n.title}</div>
                          {n.body && <div className="mt-0.5 text-slate-300">{n.body}</div>}
                          <div className="mt-1 text-[11px] text-slate-500">
                            {n.type} · {new Date(n.created_at).toLocaleString()}
                          </div>
                        </div>
                      </div>
                      {n.is_read === 0 && (
                        <button
                          type="button"
                          onClick={() => handleMarkNotifRead(n.id)}
                          className="shrink-0 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-white/10"
                        >
                          Mark read
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>

              <PaginationBar
                page={notifPage}
                limit={notifLimit}
                total={notifTotal}
                onPageChange={setNotifPage}
                onLimitChange={(l) => {
                  setNotifLimit(l);
                  setNotifPage(1);
                }}
              />
            </Card>

            <Card title="Notification Preferences" subtitle="Control which events notify you">
              {!prefs ? (
                <p className="text-xs text-slate-400">Loading preferences...</p>
              ) : (
                <div className="space-y-3 text-xs">
                  {(
                    [
                      ["notify_on_reply", "Comment Replies"],
                      ["notify_on_vote", "Upvotes & Votes"],
                      ["notify_on_mention", "Mentions (@username)"],
                      ["notify_on_announcement", "Announcements"],
                      ["notify_on_recent_comment", "Thread Activity"],
                      ["notify_on_comment_delete", "Comment Deletions"],
                      ["notify_on_mod_action", "Moderation Actions"],
                    ] as Array<[keyof NotificationPreferences, string]>
                  ).map(([key, label]) => (
                    <label
                      key={key}
                      className="flex cursor-pointer items-center justify-between rounded-xl border border-white/10 bg-slate-950/60 px-3.5 py-2.5"
                    >
                      <span className="font-medium text-slate-200">{label}</span>
                      <input
                        type="checkbox"
                        checked={Boolean(prefs[key])}
                        onChange={() => handleTogglePref(key)}
                        className="h-4 w-4 accent-indigo-500"
                      />
                    </label>
                  ))}
                </div>
              )}
            </Card>
          </div>
        </div>
      )}

      {section === "customizations" && (
        <div className="space-y-5">
          <PageHeader
            title="Customizations Store"
            description={`Browse all ${catalog.length} items · Unlock and equip decorations, banners, nameplates, and effects`}
          />

          <Card title="Currently Equipped & Live Preview" subtitle="Active customizations displayed on your Commentum profile and comments">
            <div className="grid gap-4 lg:grid-cols-5">
              {/* Live Mini Profile Preview */}
              <div className="relative overflow-hidden rounded-2xl border border-white/10 bg-slate-950/80 p-4 lg:col-span-2 flex items-center gap-4">
                {user.customizations.banner_theme && (
                  <div className="pointer-events-none absolute inset-0 opacity-35">
                    <MediaThumb
                      url={user.customizations.banner_theme}
                      alt="Equipped banner"
                      className="h-full w-full object-cover"
                    />
                  </div>
                )}
                {user.customizations.profile_effect_url && (
                  <div className="pointer-events-none absolute inset-0 opacity-45">
                    <MediaThumb
                      url={user.customizations.profile_effect_url}
                      alt="Equipped effect"
                      className="h-full w-full object-cover"
                    />
                  </div>
                )}
                <div className="relative z-10 flex items-center gap-3.5">
                  <div className="relative h-14 w-14 shrink-0">
                    {user.avatar_url ? (
                      <img
                        src={user.avatar_url}
                        alt={user.username}
                        className="h-14 w-14 rounded-2xl border border-white/15 object-cover"
                      />
                    ) : (
                      <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-500/20 text-lg font-bold text-indigo-200">
                        {user.username.slice(0, 2).toUpperCase()}
                      </div>
                    )}
                    {user.customizations.avatar_decoration && (
                      <MediaThumb
                        url={user.customizations.avatar_decoration}
                        alt="Avatar decoration"
                        className="pointer-events-none absolute -inset-2 h-[72px] w-[72px] object-contain"
                      />
                    )}
                  </div>
                  <div className="relative z-10 min-w-0">
                    <div className="truncate text-sm font-bold text-white">{user.username}</div>
                    <div className="text-[11px] text-slate-300">Live Profile Preview</div>
                    {user.customizations.nameplate_theme && (
                      <div className="mt-1 inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-slate-900/75 px-2 py-0.5 text-[10px] text-indigo-200">
                        <MediaThumb
                          url={user.customizations.nameplate_theme}
                          alt="Nameplate"
                          className="h-4 w-8 rounded object-cover"
                        />
                        <span>{findEquippedItem(user.customizations.nameplate_theme)?.title || "Nameplate"}</span>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* 4 Equipped Slots */}
              <div className="grid gap-2.5 sm:grid-cols-2 lg:col-span-3 text-xs">
                {(
                  [
                    ["avatar_decoration", "Avatar Decoration"],
                    ["banner_theme", "Profile Banner"],
                    ["nameplate_theme", "Nameplate"],
                    ["profile_effect_url", "Profile Effect"],
                  ] as Array<[keyof Customizations, string]>
                ).map(([field, label]) => {
                  const val = user.customizations[field];
                  const item = findEquippedItem(val);
                  return (
                    <div
                      key={field}
                      className="flex items-center justify-between gap-2.5 rounded-xl border border-white/10 bg-slate-950/65 px-3 py-2.5"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        {val ? (
                          <MediaThumb
                            url={val}
                            alt={item?.title || label}
                            className="h-10 w-10 shrink-0 rounded-lg bg-slate-900 object-cover"
                          />
                        ) : (
                          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-dashed border-white/10 bg-slate-900/40 text-[10px] text-slate-500">
                            None
                          </div>
                        )}
                        <div className="min-w-0">
                          <div className="text-[11px] text-slate-400">{label}</div>
                          <div className="truncate font-semibold text-white">
                            {item?.title || (val ? "Custom Equipped" : "Empty Slot")}
                          </div>
                          {item?.category && (
                            <div className="truncate text-[10px] text-indigo-300">{item.category}</div>
                          )}
                        </div>
                      </div>
                      {val && (
                        <button
                          type="button"
                          onClick={() => handleUnequipSlot(field, label)}
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2 py-1 text-[11px] text-slate-300 hover:bg-rose-500/20 hover:text-rose-200"
                        >
                          <X className="h-3 w-3" /> Clear
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </Card>

          <Card>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setCustomViewMode("store");
                    setCustomPage(1);
                  }}
                  className={`rounded-xl px-3.5 py-2 text-xs font-semibold transition ${
                    customViewMode === "store"
                      ? "bg-indigo-600 text-white"
                      : "bg-white/5 text-slate-300 hover:text-white"
                  }`}
                >
                  Store ({catalog.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCustomViewMode("owned");
                    setCustomCategoryFilter("all");
                    setCustomPage(1);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition ${
                    customViewMode === "owned"
                      ? "bg-emerald-600 text-white"
                      : "bg-white/5 text-slate-300 hover:text-white"
                  }`}
                >
                  <PackageCheck className="h-3.5 w-3.5" />
                  Owned ({unlockedIds.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCustomViewMode("watchlist");
                    setCustomCategoryFilter("all");
                    setCustomPage(1);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition ${
                    customViewMode === "watchlist"
                      ? "bg-amber-600 text-white"
                      : "bg-white/5 text-slate-300 hover:text-white"
                  }`}
                >
                  <Bookmark className="h-3.5 w-3.5" />
                  Watchlist ({watchlistIds.length})
                </button>
              </div>
              <div className="text-xs text-slate-400">
                {customViewMode === "owned"
                  ? "Already bought & unlocked items — click Equip to switch anytime"
                  : customViewMode === "watchlist"
                  ? "Saved for future purchase — auto-moves to Owned when unlocked"
                  : "Browse full store or bookmark items to your Watchlist"}
              </div>
            </div>

            <div className="mb-4 flex flex-wrap items-center gap-2.5">
              {CUSTOM_TYPES.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => {
                    setCustomTypeFilter(t.id);
                    setCustomPage(1);
                  }}
                  className={`rounded-xl px-3 py-1.5 text-xs font-medium ${
                    customTypeFilter === t.id ? "bg-indigo-600 text-white" : "bg-white/5 text-slate-300 hover:text-white"
                  }`}
                >
                  {t.label} ({viewTypeCounts[t.id] || 0})
                </button>
              ))}
              <select
                value={customCategoryFilter}
                onChange={(e) => {
                  setCustomCategoryFilter(e.target.value);
                  setCustomPage(1);
                }}
                className="rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
              >
                <option value="all">All Categories</option>
                {customCategories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
              <select
                value={customPriceFilter}
                onChange={(e) => {
                  setCustomPriceFilter(e.target.value as "all" | "free" | "paid");
                  setCustomPage(1);
                }}
                className="rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
              >
                <option value="all">All Prices</option>
                <option value="free">Free</option>
                <option value="paid">Points Required</option>
              </select>
              <input
                value={customSearch}
                onChange={(e) => {
                  setCustomSearch(e.target.value);
                  setCustomPage(1);
                }}
                placeholder="Search title or category..."
                className="flex-1 min-w-[160px] rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white focus:outline-none"
              />
            </div>

            {pagedCatalog.length === 0 ? (
              <p className="py-6 text-center text-sm text-slate-400">
                {customViewMode === "owned"
                  ? "No unlocked items match those filters yet."
                  : customViewMode === "watchlist"
                  ? "No saved items in your watchlist match those filters."
                  : "No items match those filters."}
              </p>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {pagedCatalog.map((item) => {
                  const fieldMap: Record<string, keyof Customizations> = {
                    decoration: "avatar_decoration",
                    banner: "banner_theme",
                    nameplate: "nameplate_theme",
                    effect: "profile_effect_url",
                  };
                  const slotField = fieldMap[item.type] || "avatar_decoration";
                  const currentVal = user.customizations[slotField];
                  const isEquipped = Boolean(currentVal && (currentVal === item.url || currentVal === item.id));
                  const isUnlocked = unlockedSet.has(item.id);
                  const isSaved = watchlistSet.has(item.id);
                  return (
                    <div
                      key={item.id}
                      className={`flex items-center justify-between gap-3 rounded-xl border p-3.5 ${
                        isEquipped
                          ? "border-emerald-400/40 bg-emerald-500/10"
                          : isUnlocked
                          ? "border-indigo-400/25 bg-indigo-500/5"
                          : "border-white/10 bg-slate-950/65"
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        {item.url && (
                          <MediaThumb
                            url={item.url}
                            alt={item.title}
                            className="h-11 w-11 shrink-0 rounded-xl bg-slate-900 object-cover"
                          />
                        )}
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-semibold text-white">{item.title}</span>
                            {isUnlocked && (
                              <span className="shrink-0 rounded-md bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-medium text-emerald-200">
                                Owned
                              </span>
                            )}
                          </div>
                          <div className="truncate text-[11px] text-slate-400">
                            {item.type} · {item.category} · {item.points_required === 0 ? "Free" : `${item.points_required} pts`}
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {!isUnlocked && (
                          <button
                            type="button"
                            onClick={() => handleToggleWatchlist(item)}
                            title={isSaved ? "Remove from watchlist" : "Save to watchlist"}
                            className={`rounded-xl p-2 text-xs transition ${
                              isSaved
                                ? "border border-amber-400/35 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30"
                                : "border border-white/10 bg-white/5 text-slate-300 hover:bg-white/15 hover:text-white"
                            }`}
                          >
                            {isSaved ? <BookmarkCheck className="h-3.5 w-3.5" /> : <Bookmark className="h-3.5 w-3.5" />}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleEquipCustomization(item)}
                          className={`shrink-0 rounded-xl px-3 py-1.5 text-xs font-semibold ${
                            isEquipped
                              ? "border border-emerald-400/35 bg-emerald-500/20 text-emerald-200"
                              : "bg-indigo-500/20 text-indigo-200 hover:bg-indigo-500/35"
                          }`}
                        >
                          <Sparkles className="mr-1 inline h-3.5 w-3.5" />
                          {isEquipped ? "Equipped" : isUnlocked || item.points_required === 0 ? "Equip" : "Unlock & Equip"}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <PaginationBar
              page={customPage}
              limit={customLimit}
              total={filteredCatalog.length}
              onPageChange={setCustomPage}
              onLimitChange={(l) => {
                setCustomLimit(l);
                setCustomPage(1);
              }}
            />
          </Card>
        </div>
      )}

      {section === "leaderboard" && (
        <div className="space-y-6">
          <PageHeader title="Leaderboard & Points Rules" description="Top contributors across Commentum" />

          <div className="grid gap-6 lg:grid-cols-3">
            <Card title="Community Leaderboard" subtitle={`${lbTotal.toLocaleString()} ranked members`} className="lg:col-span-2">
              <div className="space-y-2">
                {leaderboard.map((entry) => (
                  <div
                    key={entry.user_id}
                    className="flex items-center justify-between rounded-xl border border-white/10 bg-slate-950/60 px-4 py-2.5 text-xs"
                  >
                    <div className="flex items-center gap-3">
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-500/15 font-bold text-amber-300">
                        #{entry.rank}
                      </span>
                      {entry.avatar_url && (
                        <div className="relative h-8 w-8 shrink-0">
                          <img src={entry.avatar_url} alt={entry.username} className="h-8 w-8 rounded-full object-cover" />
                          {entry.customizations?.avatar_decoration && (
                            <MediaThumb
                              url={entry.customizations.avatar_decoration}
                              alt="Decoration"
                              className="pointer-events-none absolute -inset-1 h-10 w-10 object-contain"
                            />
                          )}
                        </div>
                      )}
                      <div>
                        <div className="font-semibold text-white">{entry.username}</div>
                        <div className="text-[11px] capitalize text-slate-400">Tier: {entry.tier}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 font-bold text-amber-300">
                      <Trophy className="h-3.5 w-3.5" />
                      {entry.display_points || (entry.total_points ?? entry.points ?? 0).toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>

              <PaginationBar
                page={lbPage}
                limit={lbLimit}
                total={lbTotal}
                onPageChange={setLbPage}
                onLimitChange={(l) => {
                  setLbLimit(l);
                  setLbPage(1);
                }}
              />
            </Card>

            <Card title="How Points Work" subtitle="Active earning & penalty rules">
              {!pointsConfig ? (
                <p className="text-xs text-slate-400">Loading config...</p>
              ) : (
                <div className="space-y-2 text-xs">
                  {Object.entries(pointsConfig).map(([k, v]) => (
                    <div
                      key={k}
                      className="flex items-center justify-between rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2"
                    >
                      <span className="text-slate-300">{k.replace(/_/g, " ")}</span>
                      <span className="font-semibold text-amber-300">
                        {typeof v === "object" && v !== null ? JSON.stringify(v) : String(v)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>
        </div>
      )}

      {section === "announcements" && (
        <div className="space-y-5">
          <PageHeader title="Announcements" description="Platform updates and news" />

          <Card>
            <div className="mb-4 flex flex-wrap gap-3">
              <input
                value={annSearch}
                onChange={(e) => setAnnSearch(e.target.value)}
                placeholder="Filter announcements..."
                className="flex-1 min-w-[180px] rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white focus:outline-none"
              />
              <select
                value={annCategory}
                onChange={(e) => {
                  setAnnCategory(e.target.value);
                  setAnnPage(1);
                }}
                className="rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                <option value="">All Categories</option>
                <option value="announcement">Announcement</option>
                <option value="update">Update</option>
                <option value="maintenance">Maintenance</option>
                <option value="feature">Feature</option>
                <option value="release">Release</option>
              </select>
            </div>

            <div className="space-y-3">
              {filteredAnnouncements.length === 0 ? (
                <p className="py-6 text-center text-sm text-slate-400">No announcements available.</p>
              ) : (
                filteredAnnouncements.map((a) => (
                  <div key={a.id} className="rounded-xl border border-white/10 bg-slate-950/65 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Megaphone className="h-4 w-4 text-indigo-400" />
                        <h3 className="text-sm font-bold text-white">{a.title}</h3>
                        <span className="rounded bg-white/10 px-2 py-0.5 text-[10px] uppercase text-slate-300">
                          {a.category}
                        </span>
                      </div>
                      {a.is_read === 0 && (
                        <button
                          type="button"
                          onClick={() => handleMarkAnnouncementRead(a.id)}
                          className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-white/10"
                        >
                          Mark read
                        </button>
                      )}
                    </div>
                    <p className="mt-1.5 text-xs font-medium text-slate-300">{a.short_description}</p>
                    {a.full_content && <p className="mt-2 whitespace-pre-wrap text-xs text-slate-400">{a.full_content}</p>}
                  </div>
                ))
              )}
            </div>

            <PaginationBar
              page={annPage}
              limit={annLimit}
              total={annTotal}
              onPageChange={setAnnPage}
              onLimitChange={(l) => {
                setAnnLimit(l);
                setAnnPage(1);
              }}
            />
          </Card>
        </div>
      )}

      {section === "requests" && (
        <div className="space-y-6">
          <PageHeader
            title="Developer & Staff Requests"
            description="Apply for a Commentum client X-Api-Token or request community moderation access"
          />

          <div className="grid gap-6 lg:grid-cols-2">
            <Card title="Request Developer App API Key" subtitle="Integrate Commentum comments into your app or website">
              <form onSubmit={handleSubmitAppRequest} className="space-y-3">
                <InputField
                  label="App Name"
                  value={appName}
                  onChange={setAppName}
                  placeholder="e.g. My Commentum Client"
                  required
                />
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
                  <InputField
                    label="Website / Repo URL"
                    value={appWebsite}
                    onChange={setAppWebsite}
                    placeholder="https://commentum.duckdns.org"
                  />
                </div>
                <InputField
                  label="Discord Server ID (optional — auto-sets up logs + Mod role on approval)"
                  value={appDiscordServer}
                  onChange={setAppDiscordServer}
                  placeholder="Right-click server -> Copy Server ID"
                />
                <InputField
                  label="Reason / Usage Notes"
                  value={appReason}
                  onChange={setAppReason}
                  placeholder="Describe your app and expected traffic"
                  required
                />
                <button
                  type="submit"
                  className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
                >
                  <Send className="h-4 w-4" /> Submit App Request
                </button>
              </form>
            </Card>

            <Card title="Request Staff Role" subtitle="Apply for Moderator, Admin, or Super Admin access">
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
                <button
                  type="submit"
                  className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500"
                >
                  <ShieldAlert className="h-4 w-4" /> Submit Role Request
                </button>
              </form>
            </Card>

            <Card title="My Submitted Requests" subtitle={`${filteredRequests.length} matching request(s)`} className="lg:col-span-2">
              <div className="mb-3 flex flex-wrap gap-2">
                <select
                  value={reqStatusFilter}
                  onChange={(e) => setReqStatusFilter(e.target.value)}
                  className="rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
                >
                  <option value="all">All Statuses</option>
                  <option value="pending">Pending</option>
                  <option value="approved">Approved</option>
                  <option value="rejected">Rejected</option>
                </select>
                <select
                  value={reqTypeFilter}
                  onChange={(e) => setReqTypeFilter(e.target.value)}
                  className="rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
                >
                  <option value="all">All Types</option>
                  <option value="client_app">App API Key</option>
                  <option value="role_access">Staff Role</option>
                </select>
              </div>

              {filteredRequests.length === 0 ? (
                <p className="text-xs text-slate-400">No requests match those filters.</p>
              ) : (
                <div className="space-y-2">
                  {filteredRequests.map((r) => (
                    <div
                      key={r.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-slate-950/60 px-4 py-3 text-xs"
                    >
                      <div>
                        <div className="font-semibold text-white">
                          #{r.id} · {r.request_type === "client_app" ? `App: ${r.app_name}` : `Role: ${r.requested_role}`}
                        </div>
                        <div className="text-slate-400">{r.reason}</div>
                        {r.review_notes && <div className="mt-1 text-indigo-300">Note: {r.review_notes}</div>}
                      </div>
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium uppercase ${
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
            </Card>
          </div>
        </div>
      )}
    </div>
  );
}
