"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  Activity,
  Archive,
  Ban,
  BarChart3,
  Bot,
  Check,
  Download,
  Edit3,
  Link2,
  Megaphone,
  Plus,
  RefreshCw,
  Save,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { apiFetch, getApiBase, getStoredTokens } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import {
  BannerMessage,
  Card,
  InputField,
  PageHeader,
  PaginationBar,
  RolePills,
  SecretTokenField,
} from "@/components/UI";
import type {
  AccessRequest,
  AnnouncementItem,
  ClientApp,
  DantotsuStatus,
  DiscordServerConfig,
  SystemStats,
  UserProfile,
} from "@/lib/types";

export type AdminSection =
  | "admin-overview"
  | "admin-requests"
  | "admin-apps"
  | "admin-users"
  | "admin-announcements"
  | "admin-discord"
  | "owner-settings";

interface AnnouncementAnalytics {
  view_count: number;
  logged_views: number;
  unique_viewers: number;
  read_count: number;
}

const PLATFORMS = ["android", "ios", "desktop", "web", "bot", "server", "other"];
const APP_STATUSES = ["pending", "active", "suspended", "revoked"];
const ANN_CATEGORIES = ["announcement", "update", "maintenance", "feature", "release"];

export function AdminOwnerWorkspace({ section }: { section: AdminSection }) {
  const { user } = useAuth();
  const isOwnerOrSuper = user?.is_owner === 1 || user?.is_super_admin === 1;

  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [freshToken, setFreshToken] = useState<{ label: string; token: string } | null>(null);

  // Overview state
  const [stats, setStats] = useState<SystemStats | null>(null);
  const [syncStatus, setSyncStatus] = useState<DantotsuStatus | null>(null);

  // Requests state
  const [requests, setRequests] = useState<AccessRequest[]>([]);
  const [reqTotal, setReqTotal] = useState(0);
  const [reqPage, setReqPage] = useState(1);
  const [reqLimit, setReqLimit] = useState(25);
  const [reqStatus, setReqStatus] = useState("pending");
  const [reqType, setReqType] = useState("");

  // Apps state
  const [apps, setApps] = useState<ClientApp[]>([]);
  const [appsTotal, setAppsTotal] = useState(0);
  const [appsPage, setAppsPage] = useState(1);
  const [appsLimit, setAppsLimit] = useState(25);
  const [appsStatus, setAppsStatus] = useState("");
  const [showCreateApp, setShowCreateApp] = useState(false);
  const [createAppName, setCreateAppName] = useState("");
  const [createAppSlug, setCreateAppSlug] = useState("");
  const [createAppPlatform, setCreateAppPlatform] = useState("android");
  const [createAppWebsite, setCreateAppWebsite] = useState("");
  const [createAppDesc, setCreateAppDesc] = useState("");
  const [createAppRpm, setCreateAppRpm] = useState("120");
  const [createAppOwnerId, setCreateAppOwnerId] = useState("");

  const [editingAppId, setEditingAppId] = useState<number | null>(null);
  const [editAppName, setEditAppName] = useState("");
  const [editAppPlatform, setEditAppPlatform] = useState("other");
  const [editAppWebsite, setEditAppWebsite] = useState("");
  const [editAppDesc, setEditAppDesc] = useState("");
  const [editAppStatus, setEditAppStatus] = useState("active");
  const [editAppRpm, setEditAppRpm] = useState("120");
  const [editAppOwnerId, setEditAppOwnerId] = useState("");

  // Users state
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [usersTotal, setUsersTotal] = useState(0);
  const [usersPage, setUsersPage] = useState(1);
  const [usersLimit, setUsersLimit] = useState(25);
  const [userQuery, setUserQuery] = useState("");
  const [userRoleFilter, setUserRoleFilter] = useState("");
  const [userBannedFilter, setUserBannedFilter] = useState<"" | "true" | "false">("");
  const [userMutedFilter, setUserMutedFilter] = useState<"" | "true" | "false">("");

  // Announcements state
  const [announcements, setAnnouncements] = useState<AnnouncementItem[]>([]);
  const [annTotal, setAnnTotal] = useState(0);
  const [annPage, setAnnPage] = useState(1);
  const [annLimit, setAnnLimit] = useState(20);
  const [annStatusFilter, setAnnStatusFilter] = useState("all");
  const [annCategoryFilter, setAnnCategoryFilter] = useState("");
  const [annTitle, setAnnTitle] = useState("");
  const [annShort, setAnnShort] = useState("");
  const [annFull, setAnnFull] = useState("");
  const [annCat, setAnnCat] = useState("announcement");
  const [annPriority, setAnnPriority] = useState("1");
  const [annPinned, setAnnPinned] = useState(true);
  const [annFeatured, setAnnFeatured] = useState(false);
  const [annPublishNow, setAnnPublishNow] = useState(true);
  const [editingAnnId, setEditingAnnId] = useState<number | null>(null);
  const [analyticsById, setAnalyticsById] = useState<Record<number, AnnouncementAnalytics>>({});

  // Discord state
  const [discordServers, setDiscordServers] = useState<DiscordServerConfig[]>([]);
  const [editingGuildId, setEditingGuildId] = useState<string | null>(null);
  const [guildForm, setGuildForm] = useState({
    user_activity_channel_id: "",
    updates_channel_id: "",
    moderation_channel_id: "",
    clients_channel_id: "",
    role_requests_channel_id: "",
    notification_types: "",
    enabled: true,
  });

  // Owner Settings & Media state
  const [settingsMap, setSettingsMap] = useState<Record<string, unknown>>({});
  const [settingsJson, setSettingsJson] = useState("{}");
  const [settingsRawMode, setSettingsRawMode] = useState(false);

  const [resolveTracker, setResolveTracker] = useState("anilist");
  const [resolveMediaId, setResolveMediaId] = useState("");
  const [resolvedResult, setResolvedResult] = useState<{
    canonical_id?: number | null;
    media_ids?: Record<string, string>;
  } | null>(null);

  const [mapAL, setMapAL] = useState("");
  const [mapMAL, setMapMAL] = useState("");
  const [mapSimkl, setMapSimkl] = useState("");
  const [mapType, setMapType] = useState("ANIME");

  const loadOverview = useCallback(async () => {
    const [sRes, dRes] = await Promise.allSettled([
      apiFetch<{ stats: SystemStats }>("/v1/ops/stats"),
      apiFetch<DantotsuStatus>("/v1/ops/dantotsu/status"),
    ]);
    if (sRes.status === "fulfilled") setStats(sRes.value.stats);
    if (dRes.status === "fulfilled") setSyncStatus(dRes.value);
  }, []);

  const loadRequests = useCallback(async () => {
    const qs = new URLSearchParams({
      page: String(reqPage),
      limit: String(reqLimit),
    });
    if (reqStatus && reqStatus !== "all") qs.set("status", reqStatus);
    if (reqType) qs.set("type", reqType);
    try {
      const res = await apiFetch<{ requests: AccessRequest[]; total: number }>(
        `/v1/ops/requests?${qs.toString()}`
      );
      setRequests(res.requests || []);
      setReqTotal(res.total || 0);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load requests" });
    }
  }, [reqPage, reqLimit, reqStatus, reqType]);

  const loadApps = useCallback(async () => {
    const qs = new URLSearchParams({
      page: String(appsPage),
      limit: String(appsLimit),
    });
    if (appsStatus) qs.set("status", appsStatus);
    try {
      const res = await apiFetch<{ apps: ClientApp[]; total: number }>(
        `/v1/ops/apps?${qs.toString()}`
      );
      setApps(res.apps || []);
      setAppsTotal(res.total || 0);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load apps" });
    }
  }, [appsPage, appsLimit, appsStatus]);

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

  const loadAnnouncements = useCallback(async () => {
    const qs = new URLSearchParams({
      status: annStatusFilter || "all",
      page: String(annPage),
      limit: String(annLimit),
    });
    if (annCategoryFilter) qs.set("category", annCategoryFilter);
    try {
      const res = await apiFetch<{ announcements: AnnouncementItem[]; total: number }>(
        `/v1/announcements?${qs.toString()}`
      );
      setAnnouncements(res.announcements || []);
      setAnnTotal(res.total || 0);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load announcements" });
    }
  }, [annStatusFilter, annCategoryFilter, annPage, annLimit]);

  const loadDiscord = useCallback(async () => {
    try {
      const res = await apiFetch<{ servers: DiscordServerConfig[] }>("/v1/ops/discord");
      setDiscordServers(res.servers || []);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load Discord config" });
    }
  }, []);

  const loadSettings = useCallback(async () => {
    if (!isOwnerOrSuper) return;
    try {
      const res = await apiFetch<{ settings: Record<string, unknown> }>("/v1/ops/settings");
      const map = res.settings || {};
      setSettingsMap(map);
      setSettingsJson(JSON.stringify(map, null, 2));
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load settings" });
    }
  }, [isOwnerOrSuper]);

  useEffect(() => {
    if (section === "admin-overview") void loadOverview();
    if (section === "admin-requests") void loadRequests();
    if (section === "admin-apps") void loadApps();
    if (section === "admin-users") void loadUsers();
    if (section === "admin-announcements") void loadAnnouncements();
    if (section === "admin-discord") void loadDiscord();
    if (section === "owner-settings") void loadSettings();
  }, [
    section,
    loadOverview,
    loadRequests,
    loadApps,
    loadUsers,
    loadAnnouncements,
    loadDiscord,
    loadSettings,
  ]);

  // Request review
  const handleReviewRequest = async (id: number, action: "approve" | "reject") => {
    setNotice(null);
    const notes =
      action === "reject"
        ? window.prompt("Rejection reason:", "Does not meet requirements") || ""
        : "Approved via portal";
    if (action === "reject" && !notes) return;
    try {
      const res = await apiFetch<{ api_token?: string }>(`/v1/ops/requests/${id}/${action}`, {
        method: "POST",
        body: JSON.stringify({ notes }),
      });
      if (res.api_token) {
        setFreshToken({ label: `Approved App Request #${id} X-Api-Token`, token: res.api_token });
      }
      setNotice({ type: "success", text: `Request #${id} ${action}d.` });
      void loadRequests();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Action failed" });
    }
  };

  // App handlers
  const handleCreateApp = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    try {
      const payload: Record<string, unknown> = {
        name: createAppName.trim(),
        platform: createAppPlatform,
        website_url: createAppWebsite.trim(),
        description: createAppDesc.trim(),
        rate_limit_rpm: Number(createAppRpm) || 120,
      };
      if (createAppSlug.trim()) payload.slug = createAppSlug.trim();
      if (createAppOwnerId.trim()) payload.owner_user_id = Number(createAppOwnerId.trim());
      const res = await apiFetch<{ app: ClientApp; api_token: string }>("/v1/ops/apps", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setFreshToken({ label: `New App "${res.app?.name || createAppName}" X-Api-Token`, token: res.api_token });
      setCreateAppName("");
      setCreateAppSlug("");
      setCreateAppWebsite("");
      setCreateAppDesc("");
      setCreateAppOwnerId("");
      setShowCreateApp(false);
      setNotice({ type: "success", text: "Created new client app and generated X-Api-Token." });
      void loadApps();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Create app failed" });
    }
  };

  const startEditApp = (a: ClientApp) => {
    setEditingAppId(a.id);
    setEditAppName(a.name);
    setEditAppPlatform(a.platform || "other");
    setEditAppWebsite(a.website_url || "");
    setEditAppDesc(a.description || "");
    setEditAppStatus(a.status || "active");
    setEditAppRpm(String(a.rate_limit_rpm || 120));
    setEditAppOwnerId(String(a.owner_user_id));
  };

  const handleSaveEditApp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingAppId) return;
    setNotice(null);
    try {
      await apiFetch(`/v1/ops/apps/${editingAppId}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: editAppName.trim(),
          platform: editAppPlatform,
          website_url: editAppWebsite.trim(),
          description: editAppDesc.trim(),
          status: editAppStatus,
          rate_limit_rpm: Number(editAppRpm) || 120,
          owner_user_id: Number(editAppOwnerId) || undefined,
        }),
      });
      setEditingAppId(null);
      setNotice({ type: "success", text: `Updated app #${editingAppId}.` });
      void loadApps();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Update failed" });
    }
  };

  const handleRotateAppToken = async (app: ClientApp) => {
    if (!window.confirm(`Rotate X-Api-Token for ${app.name}? Existing clients using the old token will fail immediately.`)) {
      return;
    }
    try {
      const res = await apiFetch<{ api_token: string }>(`/v1/ops/apps/${app.id}/rotate-token`, {
        method: "POST",
      });
      setFreshToken({ label: `Rotated Token for ${app.name}`, token: res.api_token });
      setNotice({ type: "success", text: `Rotated X-Api-Token for ${app.name}.` });
      void loadApps();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Rotate failed" });
    }
  };

  // Users handlers
  const handleChangeRole = async (uid: number, role: string) => {
    try {
      await apiFetch(`/v1/users/${uid}/role`, {
        method: "PATCH",
        body: JSON.stringify({ role, reason: "Updated from control center" }),
      });
      setNotice({ type: "success", text: `Updated user #${uid} role to ${role}.` });
      void loadUsers();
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
        const reason = window.prompt(`Ban reason for ${u.username}:`, "Violated community rules");
        if (!reason) return;
        await apiFetch(`/v1/users/${u.id}/ban`, {
          method: "POST",
          body: JSON.stringify({ reason }),
        });
        setNotice({ type: "success", text: `Banned ${u.username}.` });
      }
      void loadUsers();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Ban update failed" });
    }
  };

  const handleMuteToggle = async (u: UserProfile) => {
    try {
      if (u.restrictions.muted === 1) {
        await apiFetch(`/v1/users/${u.id}/mute`, { method: "DELETE" });
        setNotice({ type: "success", text: `Unmuted ${u.username}.` });
      } else {
        const hoursRaw = window.prompt(`Mute duration in hours for ${u.username}:`, "24");
        if (!hoursRaw) return;
        const hours = Number(hoursRaw) || 24;
        await apiFetch(`/v1/users/${u.id}/mute`, {
          method: "POST",
          body: JSON.stringify({ duration_hours: hours, reason: "Muted from control center" }),
        });
        setNotice({ type: "success", text: `Muted ${u.username} for ${hours}h.` });
      }
      void loadUsers();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Mute failed" });
    }
  };

  const handleWarnUser = async (u: UserProfile) => {
    const reason = window.prompt(`Warning reason for ${u.username}:`, "Please follow guidelines");
    if (!reason) return;
    try {
      await apiFetch(`/v1/users/${u.id}/warn`, {
        method: "POST",
        body: JSON.stringify({ reason }),
      });
      setNotice({ type: "success", text: `Warned ${u.username}.` });
      void loadUsers();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Warn failed" });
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

  const handleRefreshPoints = async (u: UserProfile) => {
    try {
      await apiFetch(`/v1/users/${u.id}/points/refresh`, { method: "POST" });
      setNotice({ type: "success", text: `Recalculated points for ${u.username}.` });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Refresh points failed" });
    }
  };

  // Announcements handlers
  const handleSaveAnnouncement = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    try {
      if (editingAnnId) {
        await apiFetch(`/v1/announcements/${editingAnnId}`, {
          method: "PATCH",
          body: JSON.stringify({
            title: annTitle.trim(),
            short_description: annShort.trim(),
            full_content: annFull.trim(),
            category: annCat,
            priority: Number(annPriority) || 1,
            pinned: annPinned ? 1 : 0,
            featured: annFeatured ? 1 : 0,
          }),
        });
        setNotice({ type: "success", text: `Updated announcement #${editingAnnId}.` });
        setEditingAnnId(null);
      } else {
        await apiFetch("/v1/announcements", {
          method: "POST",
          body: JSON.stringify({
            global: 1,
            title: annTitle.trim(),
            short_description: annShort.trim(),
            full_content: annFull.trim(),
            category: annCat,
            priority: Number(annPriority) || 1,
            pinned: annPinned ? 1 : 0,
            featured: annFeatured ? 1 : 0,
            publish: annPublishNow ? 1 : 0,
          }),
        });
        setNotice({
          type: "success",
          text: annPublishNow ? "Published global announcement!" : "Saved draft announcement.",
        });
      }
      setAnnTitle("");
      setAnnShort("");
      setAnnFull("");
      void loadAnnouncements();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to save announcement" });
    }
  };

  const handleAnnAction = async (id: number, action: "publish" | "archive" | "delete") => {
    try {
      if (action === "delete") {
        if (!window.confirm(`Delete announcement #${id}?`)) return;
        await apiFetch(`/v1/announcements/${id}`, { method: "DELETE" });
      } else {
        await apiFetch(`/v1/announcements/${id}/${action}`, { method: "POST" });
      }
      setNotice({ type: "success", text: `Announcement #${id} ${action}d.` });
      void loadAnnouncements();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Action failed" });
    }
  };

  const handleLoadAnnAnalytics = async (id: number) => {
    try {
      const res = await apiFetch<{ analytics: AnnouncementAnalytics }>(`/v1/announcements/${id}/analytics`);
      if (res.analytics) {
        setAnalyticsById((prev) => ({ ...prev, [id]: res.analytics }));
      }
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Analytics unavailable" });
    }
  };

  // Discord handlers
  const startEditGuild = (s: DiscordServerConfig) => {
    setEditingGuildId(s.guild_id);
    setGuildForm({
      user_activity_channel_id: s.user_activity_channel_id || "",
      updates_channel_id: s.updates_channel_id || "",
      moderation_channel_id: s.moderation_channel_id || "",
      clients_channel_id: s.clients_channel_id || "",
      role_requests_channel_id: s.role_requests_channel_id || "",
      notification_types: (s.notification_types || []).join(", "),
      enabled: s.enabled === 1,
    });
  };

  const handleSaveGuild = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingGuildId) return;
    try {
      await apiFetch(`/v1/ops/discord/${editingGuildId}`, {
        method: "PATCH",
        body: JSON.stringify({
          user_activity_channel_id: guildForm.user_activity_channel_id.trim(),
          updates_channel_id: guildForm.updates_channel_id.trim(),
          moderation_channel_id: guildForm.moderation_channel_id.trim(),
          clients_channel_id: guildForm.clients_channel_id.trim(),
          role_requests_channel_id: guildForm.role_requests_channel_id.trim(),
          enabled: guildForm.enabled ? 1 : 0,
          notification_types: guildForm.notification_types
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
        }),
      });
      setEditingGuildId(null);
      setNotice({ type: "success", text: `Saved Discord configuration for guild ${editingGuildId}.` });
      void loadDiscord();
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

  // Owner Settings + Media + Backup handlers
  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const payload = settingsRawMode ? JSON.parse(settingsJson) : settingsMap;
      const res = await apiFetch<{ settings: Record<string, unknown> }>("/v1/ops/settings", {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      const updated = res.settings || payload;
      setSettingsMap(updated);
      setSettingsJson(JSON.stringify(updated, null, 2));
      setNotice({ type: "success", text: "Saved runtime settings and refreshed cache!" });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Invalid JSON or save error" });
    }
  };

  const handleResolveMedia = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resolveMediaId.trim()) return;
    try {
      const res = await apiFetch<{ canonical_id?: number | null; media_ids?: Record<string, string> }>(
        `/v1/media/${resolveTracker}/${encodeURIComponent(resolveMediaId.trim())}/resolve`
      );
      setResolvedResult({ canonical_id: res.canonical_id, media_ids: res.media_ids });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Media resolve failed" });
    }
  };

  const handleSaveMediaMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    const al = mapAL.trim();
    const mal = mapMAL.trim();
    const simkl = mapSimkl.trim();
    const anchor = al || mal || simkl;
    if (!anchor) {
      setNotice({ type: "error", text: "Provide at least one tracker ID to save a mapping." });
      return;
    }
    const canonicalKey = `${(mapType.trim() || "ANIME").toLowerCase()}:${anchor}`;
    const mappings = [
      al ? { canonical_key: canonicalKey, tracker: "anilist", external_id: al } : null,
      mal ? { canonical_key: canonicalKey, tracker: "mal", external_id: mal } : null,
      simkl ? { canonical_key: canonicalKey, tracker: "simkl", external_id: simkl } : null,
    ].filter(Boolean);

    try {
      await apiFetch("/v1/ops/media-mappings", {
        method: "POST",
        body: JSON.stringify({ mappings }),
      });
      setMapAL("");
      setMapMAL("");
      setMapSimkl("");
      setNotice({ type: "success", text: `Saved ${mappings.length} cross-tracker media mapping(s)!` });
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

      {freshToken && (
        <div className="rounded-2xl border border-amber-400/40 bg-amber-500/10 p-4 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-amber-200">{freshToken.label}</span>
            <button
              type="button"
              onClick={() => setFreshToken(null)}
              className="text-xs text-slate-400 hover:text-white"
            >
              Dismiss
            </button>
          </div>
          <SecretTokenField label="New X-Api-Token" token={freshToken.token} />
        </div>
      )}

      {/* 1. System Overview */}
      {section === "admin-overview" && (
        <>
          <PageHeader
            title="System Overview"
            description="Platform health, live activity counters, and cross-service telemetry"
            actions={
              <button
                type="button"
                onClick={() => void loadOverview()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-slate-200 hover:bg-white/10"
              >
                <RefreshCw className="h-3.5 w-3.5" /> Refresh Stats
              </button>
            }
          />

          {stats && (
            <div className="grid gap-4 grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7">
              {[
                { label: "Total Users", val: stats.total_users, cls: "text-white" },
                { label: "Client Apps", val: stats.total_clients, cls: "text-sky-300" },
                { label: "Comments", val: stats.total_comments, cls: "text-indigo-300" },
                { label: "Pending Reports", val: stats.pending_reports, cls: "text-amber-300" },
                { label: "Total Votes", val: stats.total_votes, cls: "text-emerald-300" },
                { label: "Banned Users", val: stats.banned_users, cls: "text-rose-300" },
                { label: "Muted Users", val: stats.muted_users, cls: "text-orange-300" },
              ].map((s) => (
                <div
                  key={s.label}
                  className="rounded-2xl border border-white/10 bg-slate-900/65 p-4 text-center shadow-lg"
                >
                  <div className={`text-2xl font-bold ${s.cls}`}>{s.val.toLocaleString()}</div>
                  <div className="mt-1 text-[11px] uppercase tracking-wider text-slate-400">{s.label}</div>
                </div>
              ))}
            </div>
          )}

          <Card
            title="External Sync Bridge Status"
            subtitle="Read-only telemetry from legacy comment synchronization worker"
          >
            {syncStatus ? (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4">
                  <div className="text-[11px] uppercase text-slate-400">Bridge Worker</div>
                  <div className={`mt-1 text-base font-bold ${syncStatus.enabled ? "text-emerald-300" : "text-slate-300"}`}>
                    {syncStatus.enabled ? "Enabled" : "Paused / Disabled"}
                  </div>
                </div>
                <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4">
                  <div className="text-[11px] uppercase text-slate-400">Rate Limit State</div>
                  <div className={`mt-1 text-base font-bold ${syncStatus.rate_limited ? "text-amber-300" : "text-emerald-300"}`}>
                    {syncStatus.rate_limited ? "Throttled" : "Nominal"}
                  </div>
                </div>
                <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4">
                  <div className="text-[11px] uppercase text-slate-400">Mapped Comments</div>
                  <div className="mt-1 text-base font-bold text-white">
                    {syncStatus.mapped_comments.toLocaleString()}
                  </div>
                </div>
                <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4">
                  <div className="text-[11px] uppercase text-slate-400">Cached Auth Tokens</div>
                  <div className="mt-1 text-base font-bold text-white">
                    {syncStatus.cached_tokens.toLocaleString()}
                  </div>
                </div>
              </div>
            ) : (
              <p className="text-xs text-slate-400">Sync telemetry unavailable.</p>
            )}
          </Card>
        </>
      )}

      {/* 2. Access & App Requests */}
      {section === "admin-requests" && (
        <>
          <PageHeader
            title="Access & App Requests"
            description="Review developer API key applications and staff role promotions"
          />

          <Card
            title="Review Queue"
            subtitle={`${reqTotal.toLocaleString()} matching requests`}
            action={
              <div className="flex flex-wrap gap-2">
                <select
                  value={reqStatus}
                  onChange={(e) => {
                    setReqPage(1);
                    setReqStatus(e.target.value);
                  }}
                  className="rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
                >
                  <option value="pending">Pending</option>
                  <option value="approved">Approved</option>
                  <option value="rejected">Rejected</option>
                  <option value="all">All Statuses</option>
                </select>
                <select
                  value={reqType}
                  onChange={(e) => {
                    setReqPage(1);
                    setReqType(e.target.value);
                  }}
                  className="rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
                >
                  <option value="">All Request Types</option>
                  <option value="client_app">Developer App Keys</option>
                  <option value="role_access">Staff Role Requests</option>
                </select>
              </div>
            }
          >
            {requests.length === 0 ? (
              <p className="text-xs text-slate-400">No requests match your current filter.</p>
            ) : (
              <div className="space-y-3">
                {requests.map((r) => (
                  <div key={r.id} className="rounded-xl border border-white/10 bg-slate-950/65 p-4 text-xs space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-semibold text-white">
                        #{r.id} ·{" "}
                        {r.request_type === "client_app"
                          ? `Developer App: ${r.app_name} (${r.app_platform || "other"})`
                          : `Role Request: ${r.requested_role}`}
                        {" — "}
                        <span className="text-indigo-300">
                          {r.username} (#{r.user_id})
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {r.discord_server_id && (
                          <span className="rounded bg-indigo-500/20 px-2 py-0.5 text-[11px] text-indigo-200">
                            Guild: {r.discord_server_id}
                          </span>
                        )}
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                            r.status === "approved"
                              ? "bg-emerald-500/20 text-emerald-200"
                              : r.status === "rejected"
                              ? "bg-rose-500/20 text-rose-200"
                              : "bg-amber-500/20 text-amber-200"
                          }`}
                        >
                          {r.status}
                        </span>
                      </div>
                    </div>

                    {r.request_type === "client_app" && (
                      <div className="flex flex-wrap gap-3 text-[11px] text-slate-400">
                        {r.app_slug && <span>Slug: {r.app_slug}</span>}
                        <span>Expected RPM: {r.expected_rpm}</span>
                        {r.app_website_url && <span>URL: {r.app_website_url}</span>}
                      </div>
                    )}

                    <p className="text-slate-300">{r.reason}</p>
                    {r.experience && <p className="text-[11px] text-slate-400">Experience: {r.experience}</p>}
                    {r.review_notes && (
                      <p className="text-[11px] text-slate-400">
                        Review Note: {r.review_notes} {r.reviewer_username ? `(${r.reviewer_username})` : ""}
                      </p>
                    )}

                    {r.status === "pending" && (
                      <div className="flex gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => void handleReviewRequest(r.id, "approve")}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
                        >
                          <Check className="h-3.5 w-3.5" /> Approve
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleReviewRequest(r.id, "reject")}
                          className="inline-flex items-center gap-1 rounded-lg bg-rose-600/80 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500"
                        >
                          <X className="h-3.5 w-3.5" /> Reject
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            <PaginationBar
              page={reqPage}
              limit={reqLimit}
              total={reqTotal}
              onPageChange={setReqPage}
              onLimitChange={(n) => {
                setReqLimit(n);
                setReqPage(1);
              }}
            />
          </Card>
        </>
      )}

      {/* 3. Developer Apps Registry */}
      {section === "admin-apps" && (
        <>
          <PageHeader
            title="Developer Apps Registry"
            description="Inspect client tokens, rate limits, owners, and create new API integrations"
            actions={
              <button
                type="button"
                onClick={() => setShowCreateApp((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
              >
                <Plus className="h-4 w-4" /> {showCreateApp ? "Close Create Form" : "Create App Direct"}
              </button>
            }
          />

          {showCreateApp && (
            <Card title="Create App Direct" subtitle="Issue an X-Api-Token immediately without approval queue">
              <form onSubmit={handleCreateApp} className="grid gap-3 md:grid-cols-2">
                <InputField
                  label="App Name"
                  value={createAppName}
                  onChange={setCreateAppName}
                  placeholder="e.g. My Commentum Client"
                  required
                />
                <InputField
                  label="Custom Slug (optional)"
                  value={createAppSlug}
                  onChange={setCreateAppSlug}
                  placeholder="e.g. my-commentum-client"
                />
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">Platform</label>
                  <select
                    value={createAppPlatform}
                    onChange={(e) => setCreateAppPlatform(e.target.value)}
                    className="w-full rounded-xl border border-white/10 bg-slate-950/75 px-3.5 py-2 text-sm text-white"
                  >
                    {PLATFORMS.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>
                <InputField
                  label="Website URL"
                  value={createAppWebsite}
                  onChange={setCreateAppWebsite}
                  placeholder="https://..."
                />
                <InputField
                  label="Rate Limit (RPM)"
                  type="number"
                  value={createAppRpm}
                  onChange={setCreateAppRpm}
                />
                <InputField
                  label="Owner User ID (optional)"
                  value={createAppOwnerId}
                  onChange={setCreateAppOwnerId}
                  placeholder="Defaults to your account"
                />
                <div className="md:col-span-2">
                  <InputField
                    label="Description"
                    value={createAppDesc}
                    onChange={setCreateAppDesc}
                    placeholder="Client application integration summary"
                  />
                </div>
                <div className="md:col-span-2 flex justify-end gap-2">
                  <button
                    type="submit"
                    className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
                  >
                    <Plus className="h-4 w-4" /> Create App & Issue Token
                  </button>
                </div>
              </form>
            </Card>
          )}

          <Card
            title="Registered Client Applications"
            subtitle={`${appsTotal.toLocaleString()} registered app(s)`}
            action={
              <select
                value={appsStatus}
                onChange={(e) => {
                  setAppsPage(1);
                  setAppsStatus(e.target.value);
                }}
                className="rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
              >
                <option value="">All Statuses</option>
                {APP_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            }
          >
            {apps.length === 0 ? (
              <p className="text-xs text-slate-400">No applications found for this filter.</p>
            ) : (
              <div className="space-y-4">
                {apps.map((a) => (
                  <div key={a.id} className="rounded-2xl border border-white/10 bg-slate-950/65 p-4 space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-bold text-white">{a.name}</span>
                          <span className="text-xs text-slate-400">({a.slug})</span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                              a.status === "active"
                                ? "bg-emerald-500/20 text-emerald-200"
                                : a.status === "pending"
                                ? "bg-amber-500/20 text-amber-200"
                                : "bg-rose-500/20 text-rose-200"
                            }`}
                          >
                            {a.status}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-400">
                          <span>App #{a.id}</span>
                          <span>Platform: {a.platform}</span>
                          <span>
                            Owner: {a.owner?.username || `User #${a.owner_user_id}`} (#{a.owner_user_id})
                          </span>
                          <span>Rate Limit: {a.rate_limit_rpm} RPM</span>
                          {typeof a.comment_count === "number" && (
                            <span>Comments: {a.comment_count.toLocaleString()}</span>
                          )}
                          {typeof a.active_session_count === "number" && (
                            <span>Sessions: {a.active_session_count.toLocaleString()}</span>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => (editingAppId === a.id ? setEditingAppId(null) : startEditApp(a))}
                          className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-white/10"
                        >
                          <Edit3 className="h-3.5 w-3.5" /> {editingAppId === a.id ? "Close Edit" : "Edit"}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRotateAppToken(a)}
                          className="inline-flex items-center gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-200 hover:bg-amber-500/20"
                        >
                          <RefreshCw className="h-3.5 w-3.5" /> Rotate Token
                        </button>
                      </div>
                    </div>

                    <SecretTokenField
                      label="X-Api-Token"
                      token={a.api_token}
                      fallbackPreview={a.token_preview}
                    />

                    {editingAppId === a.id && (
                      <form
                        onSubmit={handleSaveEditApp}
                        className="mt-3 grid gap-3 rounded-xl border border-indigo-500/30 bg-slate-900/80 p-4 md:grid-cols-2"
                      >
                        <InputField label="Name" value={editAppName} onChange={setEditAppName} required />
                        <div>
                          <label className="mb-1.5 block text-xs font-medium text-slate-300">Platform</label>
                          <select
                            value={editAppPlatform}
                            onChange={(e) => setEditAppPlatform(e.target.value)}
                            className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white"
                          >
                            {PLATFORMS.map((p) => (
                              <option key={p} value={p}>
                                {p}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="mb-1.5 block text-xs font-medium text-slate-300">Status</label>
                          <select
                            value={editAppStatus}
                            onChange={(e) => setEditAppStatus(e.target.value)}
                            className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-sm text-white"
                          >
                            {APP_STATUSES.map((s) => (
                              <option key={s} value={s}>
                                {s}
                              </option>
                            ))}
                          </select>
                        </div>
                        <InputField
                          label="Rate Limit (RPM)"
                          type="number"
                          value={editAppRpm}
                          onChange={setEditAppRpm}
                        />
                        <InputField label="Website URL" value={editAppWebsite} onChange={setEditAppWebsite} />
                        <InputField label="Owner User ID" value={editAppOwnerId} onChange={setEditAppOwnerId} />
                        <div className="md:col-span-2">
                          <InputField label="Description" value={editAppDesc} onChange={setEditAppDesc} />
                        </div>
                        <div className="md:col-span-2 flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setEditingAppId(null)}
                            className="rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-slate-300"
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
                          >
                            <Save className="h-3.5 w-3.5" /> Save Changes
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                ))}
              </div>
            )}

            <PaginationBar
              page={appsPage}
              limit={appsLimit}
              total={appsTotal}
              onPageChange={setAppsPage}
              onLimitChange={(n) => {
                setAppsLimit(n);
                setAppsPage(1);
              }}
            />
          </Card>
        </>
      )}

      {/* 4. Users, Roles & Points Control */}
      {section === "admin-users" && (
        <>
          <PageHeader
            title="Users, Roles & Points Control"
            description="Search all registered users, promote/demote staff roles, apply restrictions, or adjust reward points"
          />

          <Card title="All Users Directory" subtitle={`${usersTotal.toLocaleString()} user(s)`}>
            <div className="mb-4 flex flex-wrap gap-2">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
                <input
                  value={userQuery}
                  onChange={(e) => {
                    setUsersPage(1);
                    setUserQuery(e.target.value);
                  }}
                  placeholder="Search username or #user ID..."
                  className="w-full rounded-xl border border-white/10 bg-slate-950 pl-8 pr-3 py-1.5 text-xs text-white focus:outline-none"
                />
              </div>
              <select
                value={userRoleFilter}
                onChange={(e) => {
                  setUsersPage(1);
                  setUserRoleFilter(e.target.value);
                }}
                className="rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
              >
                <option value="">All Roles</option>
                <option value="user">User</option>
                <option value="moderator">Moderator</option>
                <option value="admin">Admin</option>
                <option value="super_admin">Super Admin</option>
                <option value="owner">Owner</option>
              </select>
              <select
                value={userBannedFilter}
                onChange={(e) => {
                  setUsersPage(1);
                  setUserBannedFilter(e.target.value as "" | "true" | "false");
                }}
                className="rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
              >
                <option value="">All Ban States</option>
                <option value="true">Banned Only</option>
                <option value="false">Not Banned</option>
              </select>
              <select
                value={userMutedFilter}
                onChange={(e) => {
                  setUsersPage(1);
                  setUserMutedFilter(e.target.value as "" | "true" | "false");
                }}
                className="rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
              >
                <option value="">All Mute States</option>
                <option value="true">Muted Only</option>
                <option value="false">Not Muted</option>
              </select>
            </div>

            {users.length === 0 ? (
              <p className="text-xs text-slate-400">No users matched these filters.</p>
            ) : (
              <div className="space-y-2.5">
                {users.map((u) => (
                  <div
                    key={u.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-slate-950/60 p-3.5 text-xs"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-white">
                          {u.username} (#{u.id})
                        </span>
                        <RolePills user={u} />
                        {u.restrictions.banned === 1 && (
                          <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] text-rose-200">
                            BANNED
                          </span>
                        )}
                        {u.restrictions.muted === 1 && (
                          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-200">
                            MUTED
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        Primary: {u.primary_tracker}
                        {u.discord ? ` · Discord: ${u.discord.username}` : ""}
                        {` · Warnings: ${u.restrictions.warnings_count}`}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        defaultValue=""
                        onChange={(e) => {
                          if (e.target.value) void handleChangeRole(u.id, e.target.value);
                          e.target.value = "";
                        }}
                        className="rounded-lg border border-white/15 bg-slate-900 px-2 py-1 text-[11px] text-slate-200"
                      >
                        <option value="" disabled>
                          Set Role...
                        </option>
                        <option value="user">user</option>
                        <option value="moderator">moderator</option>
                        <option value="admin">admin</option>
                        {isOwnerOrSuper && <option value="super_admin">super_admin</option>}
                      </select>
                      <button
                        type="button"
                        onClick={() => void handleAdjustPoints(u)}
                        className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200 hover:bg-amber-500/20"
                      >
                        Adjust Pts
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRefreshPoints(u)}
                        className="rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-slate-200 hover:bg-white/10"
                      >
                        Recalc
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleWarnUser(u)}
                        className="inline-flex items-center gap-1 rounded-lg border border-yellow-500/30 bg-yellow-500/10 px-2 py-1 text-[11px] text-yellow-200"
                      >
                        <ShieldAlert className="h-3 w-3" /> Warn
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleMuteToggle(u)}
                        className="inline-flex items-center gap-1 rounded-lg border border-orange-500/30 bg-orange-500/10 px-2 py-1 text-[11px] text-orange-200"
                      >
                        {u.restrictions.muted === 1 ? (
                          <Volume2 className="h-3 w-3" />
                        ) : (
                          <VolumeX className="h-3 w-3" />
                        )}
                        {u.restrictions.muted === 1 ? "Unmute" : "Mute"}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleBanToggle(u)}
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] ${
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
            )}

            <PaginationBar
              page={usersPage}
              limit={usersLimit}
              total={usersTotal}
              onPageChange={setUsersPage}
              onLimitChange={(n) => {
                setUsersLimit(n);
                setUsersPage(1);
              }}
            />
          </Card>
        </>
      )}

      {/* 5. Announcements Studio */}
      {section === "admin-announcements" && (
        <>
          <PageHeader
            title="Announcements Studio"
            description="Compose, schedule, publish, archive, and track read analytics for global notices"
          />

          <div className="grid gap-6 xl:grid-cols-5">
            <Card
              title={editingAnnId ? `Edit Announcement #${editingAnnId}` : "Compose Global Announcement"}
              className="xl:col-span-2"
            >
              <form onSubmit={handleSaveAnnouncement} className="space-y-3">
                <InputField label="Title" value={annTitle} onChange={setAnnTitle} required />
                <InputField label="Short Summary" value={annShort} onChange={setAnnShort} required />
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-300">Full Markdown Body</label>
                  <textarea
                    rows={4}
                    value={annFull}
                    onChange={(e) => setAnnFull(e.target.value)}
                    placeholder="Detailed announcement notes..."
                    className="w-full rounded-xl border border-white/10 bg-slate-950/75 px-3 py-2 text-xs text-white"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-slate-300">Category</label>
                    <select
                      value={annCat}
                      onChange={(e) => setAnnCat(e.target.value)}
                      className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
                    >
                      {ANN_CATEGORIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <InputField
                    label="Priority"
                    type="number"
                    value={annPriority}
                    onChange={setAnnPriority}
                  />
                </div>

                <div className="flex flex-wrap gap-4 text-xs text-slate-300 pt-1">
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={annPinned}
                      onChange={(e) => setAnnPinned(e.target.checked)}
                    />
                    Pinned
                  </label>
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={annFeatured}
                      onChange={(e) => setAnnFeatured(e.target.checked)}
                    />
                    Featured
                  </label>
                  {!editingAnnId && (
                    <label className="inline-flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={annPublishNow}
                        onChange={(e) => setAnnPublishNow(e.target.checked)}
                      />
                      Publish Immediately
                    </label>
                  )}
                </div>

                <div className="flex gap-2">
                  <button
                    type="submit"
                    className="inline-flex items-center gap-2 rounded-xl bg-purple-600 px-4 py-2 text-xs font-semibold text-white hover:bg-purple-500"
                  >
                    <Megaphone className="h-3.5 w-3.5" />
                    {editingAnnId ? "Save Update" : annPublishNow ? "Publish Announcement" : "Save Draft"}
                  </button>
                  {editingAnnId && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingAnnId(null);
                        setAnnTitle("");
                        setAnnShort("");
                        setAnnFull("");
                      }}
                      className="rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-slate-300"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            </Card>

            <Card
              title="All Announcements"
              subtitle={`${annTotal.toLocaleString()} announcement(s)`}
              className="xl:col-span-3"
              action={
                <div className="flex flex-wrap gap-2">
                  <select
                    value={annStatusFilter}
                    onChange={(e) => {
                      setAnnPage(1);
                      setAnnStatusFilter(e.target.value);
                    }}
                    className="rounded-xl border border-white/10 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                  >
                    <option value="all">All Statuses</option>
                    <option value="published">Published</option>
                    <option value="draft">Draft</option>
                    <option value="archived">Archived</option>
                  </select>
                  <select
                    value={annCategoryFilter}
                    onChange={(e) => {
                      setAnnPage(1);
                      setAnnCategoryFilter(e.target.value);
                    }}
                    className="rounded-xl border border-white/10 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                  >
                    <option value="">All Categories</option>
                    {ANN_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              }
            >
              {announcements.length === 0 ? (
                <p className="text-xs text-slate-400">No announcements found.</p>
              ) : (
                <div className="space-y-3">
                  {announcements.map((a) => {
                    const statsItem = analyticsById[a.id];
                    return (
                      <div key={a.id} className="rounded-xl border border-white/10 bg-slate-950/60 p-3.5 text-xs space-y-2">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div>
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold text-white">{a.title}</span>
                              <span className="rounded bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300">
                                {a.category}
                              </span>
                              <span
                                className={`rounded px-2 py-0.5 text-[10px] font-medium ${
                                  a.status === "published"
                                    ? "bg-emerald-500/20 text-emerald-200"
                                    : a.status === "draft"
                                    ? "bg-amber-500/20 text-amber-200"
                                    : "bg-slate-700 text-slate-300"
                                }`}
                              >
                                {a.status}
                              </span>
                            </div>
                            <p className="mt-1 text-slate-300">{a.short_description}</p>
                          </div>

                          <div className="flex flex-wrap gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingAnnId(a.id);
                                setAnnTitle(a.title);
                                setAnnShort(a.short_description);
                                setAnnFull(a.full_content || "");
                                setAnnCat(a.category || "announcement");
                                setAnnPriority(String(a.priority ?? 1));
                                setAnnPinned(a.pinned === 1);
                                setAnnFeatured(a.featured === 1);
                              }}
                              className="rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-slate-200"
                            >
                              Edit
                            </button>
                            {a.status !== "published" && (
                              <button
                                type="button"
                                onClick={() => void handleAnnAction(a.id, "publish")}
                                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/80 px-2 py-1 text-[11px] text-white"
                              >
                                <Send className="h-3 w-3" /> Publish
                              </button>
                            )}
                            {a.status === "published" && (
                              <button
                                type="button"
                                onClick={() => void handleAnnAction(a.id, "archive")}
                                className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-slate-300"
                              >
                                <Archive className="h-3 w-3" /> Archive
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleLoadAnnAnalytics(a.id)}
                              className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-2 py-1 text-[11px] text-indigo-200"
                            >
                              <BarChart3 className="h-3 w-3" /> Stats
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleAnnAction(a.id, "delete")}
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-200"
                            >
                              <Trash2 className="h-3 w-3" /> Delete
                            </button>
                          </div>
                        </div>

                        {statsItem && (
                          <div className="grid grid-cols-4 gap-2 rounded-lg border border-indigo-500/25 bg-indigo-950/30 p-2 text-center text-[11px]">
                            <div>
                              <div className="font-bold text-white">{statsItem.view_count}</div>
                              <div className="text-slate-400">Views</div>
                            </div>
                            <div>
                              <div className="font-bold text-white">{statsItem.logged_views}</div>
                              <div className="text-slate-400">Logged</div>
                            </div>
                            <div>
                              <div className="font-bold text-white">{statsItem.unique_viewers}</div>
                              <div className="text-slate-400">Unique</div>
                            </div>
                            <div>
                              <div className="font-bold text-emerald-300">{statsItem.read_count}</div>
                              <div className="text-slate-400">Reads</div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <PaginationBar
                page={annPage}
                limit={annLimit}
                total={annTotal}
                onPageChange={setAnnPage}
                onLimitChange={(n) => {
                  setAnnLimit(n);
                  setAnnPage(1);
                }}
              />
            </Card>
          </div>
        </>
      )}

      {/* 6. Discord Servers */}
      {section === "admin-discord" && (
        <>
          <PageHeader
            title="Discord Servers & Bot Controls"
            description="Configure guild logging channels, enabled notification types, and slash command registration"
            actions={
              isOwnerOrSuper && (
                <button
                  type="button"
                  onClick={() => void handleSyncCommands()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
                >
                  <Bot className="h-4 w-4" /> Sync Global Bot Commands
                </button>
              )
            }
          />

          <Card title="Connected Discord Servers" subtitle={`${discordServers.length} guild configuration(s)`}>
            {discordServers.length === 0 ? (
              <p className="text-xs text-slate-400">No Discord guilds configured yet.</p>
            ) : (
              <div className="space-y-4">
                {discordServers.map((s) => (
                  <div key={s.guild_id} className="rounded-xl border border-white/10 bg-slate-950/60 p-4 text-xs space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <div className="text-sm font-semibold text-white">
                          {s.guild_name || `Guild ${s.guild_id}`}
                        </div>
                        <div className="text-[11px] text-slate-400">
                          Guild ID: {s.guild_id} · Linked App: {s.client_id ? `#${s.client_id}` : "Global"}
                          {s.mod_role_id ? ` · Mod Role: ${s.mod_role_id}` : ""}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                            s.enabled === 1
                              ? "bg-emerald-500/20 text-emerald-200"
                              : "bg-slate-800 text-slate-400"
                          }`}
                        >
                          {s.enabled === 1 ? "Enabled" : "Disabled"}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            editingGuildId === s.guild_id ? setEditingGuildId(null) : startEditGuild(s)
                          }
                          className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs text-slate-200 hover:bg-white/10"
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                          {editingGuildId === s.guild_id ? "Close" : "Configure Channels"}
                        </button>
                      </div>
                    </div>

                    {editingGuildId === s.guild_id && (
                      <form
                        onSubmit={handleSaveGuild}
                        className="grid gap-3 rounded-xl border border-indigo-500/30 bg-slate-900/75 p-4 md:grid-cols-2"
                      >
                        <InputField
                          label="User Activity Channel ID"
                          value={guildForm.user_activity_channel_id}
                          onChange={(v) => setGuildForm((f) => ({ ...f, user_activity_channel_id: v }))}
                        />
                        <InputField
                          label="Updates Channel ID"
                          value={guildForm.updates_channel_id}
                          onChange={(v) => setGuildForm((f) => ({ ...f, updates_channel_id: v }))}
                        />
                        <InputField
                          label="Moderation Channel ID"
                          value={guildForm.moderation_channel_id}
                          onChange={(v) => setGuildForm((f) => ({ ...f, moderation_channel_id: v }))}
                        />
                        <InputField
                          label="Clients Channel ID"
                          value={guildForm.clients_channel_id}
                          onChange={(v) => setGuildForm((f) => ({ ...f, clients_channel_id: v }))}
                        />
                        <InputField
                          label="Role Requests Channel ID"
                          value={guildForm.role_requests_channel_id}
                          onChange={(v) => setGuildForm((f) => ({ ...f, role_requests_channel_id: v }))}
                        />
                        <InputField
                          label="Notification Types (comma-separated)"
                          value={guildForm.notification_types}
                          onChange={(v) => setGuildForm((f) => ({ ...f, notification_types: v }))}
                        />
                        <div className="md:col-span-2 flex items-center justify-between pt-1">
                          <label className="inline-flex items-center gap-2 text-xs text-slate-200">
                            <input
                              type="checkbox"
                              checked={guildForm.enabled}
                              onChange={(e) => setGuildForm((f) => ({ ...f, enabled: e.target.checked }))}
                            />
                            Enable Discord Bot Dispatch for this Guild
                          </label>
                          <button
                            type="submit"
                            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
                          >
                            <Save className="h-3.5 w-3.5" /> Save Guild Settings
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Card>
        </>
      )}

      {/* 7. Owner Settings, Media Mapping & Backups */}
      {section === "owner-settings" && (
        <>
          <PageHeader
            title="System Settings & Backups"
            description="Configure live platform settings, cross-tracker media mappings, and export database backups"
          />

          {!isOwnerOrSuper ? (
            <Card title="Restricted Access">
              <p className="text-xs text-slate-400">
                Only Owner or Super Admin accounts can view or modify global runtime settings.
              </p>
            </Card>
          ) : (
            <div className="grid gap-6 lg:grid-cols-2">
              <Card
                title="Runtime System Settings"
                subtitle="Live configuration persisted in system_settings"
                action={
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (!settingsRawMode) {
                          setSettingsJson(JSON.stringify(settingsMap, null, 2));
                        } else {
                          try {
                            setSettingsMap(JSON.parse(settingsJson));
                          } catch {
                            // keep raw edit on syntax error
                          }
                        }
                        setSettingsRawMode((v) => !v);
                      }}
                      className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-white/10"
                    >
                      {settingsRawMode ? "Visual Editor" : "Raw JSON"}
                    </button>
                    <span className="inline-flex items-center gap-1 text-xs text-amber-300">
                      <ShieldCheck className="h-3.5 w-3.5" /> Owner
                    </span>
                  </div>
                }
              >
                <form onSubmit={handleSaveSettings} className="space-y-3">
                  {settingsRawMode ? (
                    <textarea
                      rows={14}
                      value={settingsJson}
                      onChange={(e) => setSettingsJson(e.target.value)}
                      className="w-full rounded-xl border border-white/10 bg-slate-950 p-3 font-mono text-xs text-emerald-200"
                    />
                  ) : (
                    <div className="max-h-[420px] space-y-2.5 overflow-y-auto pr-1">
                      {Object.keys(settingsMap).length === 0 ? (
                        <p className="text-xs text-slate-400">No settings keys loaded.</p>
                      ) : (
                        Object.entries(settingsMap).map(([key, val]) => {
                          if (typeof val === "boolean") {
                            return (
                              <label
                                key={key}
                                className="flex items-center justify-between rounded-xl border border-white/10 bg-slate-950/60 px-3.5 py-2.5 text-xs"
                              >
                                <span className="font-mono text-slate-200">{key}</span>
                                <input
                                  type="checkbox"
                                  checked={val}
                                  onChange={(e) =>
                                    setSettingsMap((m) => ({ ...m, [key]: e.target.checked }))
                                  }
                                />
                              </label>
                            );
                          }
                          if (typeof val === "number" || typeof val === "string") {
                            return (
                              <div
                                key={key}
                                className="rounded-xl border border-white/10 bg-slate-950/60 px-3.5 py-2.5 space-y-1"
                              >
                                <div className="font-mono text-[11px] text-slate-400">{key}</div>
                                <input
                                  type={typeof val === "number" ? "number" : "text"}
                                  value={String(val)}
                                  onChange={(e) =>
                                    setSettingsMap((m) => ({
                                      ...m,
                                      [key]:
                                        typeof val === "number"
                                          ? Number(e.target.value || 0)
                                          : e.target.value,
                                    }))
                                  }
                                  className="w-full rounded-lg border border-white/10 bg-slate-900 px-2.5 py-1 text-xs text-white"
                                />
                              </div>
                            );
                          }
                          return (
                            <div
                              key={key}
                              className="rounded-xl border border-white/10 bg-slate-950/60 px-3.5 py-2.5 space-y-1"
                            >
                              <div className="font-mono text-[11px] text-slate-400">{key}</div>
                              <div className="font-mono text-[11px] text-emerald-200 break-all">
                                {JSON.stringify(val)}
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}

                  <button
                    type="submit"
                    className="inline-flex items-center gap-2 rounded-xl bg-amber-600 px-4 py-2 text-sm font-medium text-white hover:bg-amber-500"
                  >
                    <Save className="h-4 w-4" /> Save Settings & Refresh Cache
                  </button>
                </form>
              </Card>

              <div className="space-y-6">
                <Card
                  title="Media Resolver & Cross-Tracker Mapping"
                  subtitle="Inspect canonical IDs across AniList, MAL, and SIMKL"
                >
                  <form onSubmit={handleResolveMedia} className="mb-5 flex flex-wrap gap-2 border-b border-white/10 pb-4">
                    <select
                      value={resolveTracker}
                      onChange={(e) => setResolveTracker(e.target.value)}
                      className="rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
                    >
                      <option value="anilist">anilist</option>
                      <option value="mal">mal</option>
                      <option value="simkl">simkl</option>
                    </select>
                    <input
                      value={resolveMediaId}
                      onChange={(e) => setResolveMediaId(e.target.value)}
                      placeholder="External Media ID (e.g. 21)"
                      className="flex-1 rounded-xl border border-white/10 bg-slate-950 px-3 py-1.5 text-xs text-white"
                    />
                    <button
                      type="submit"
                      className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/5 px-3 py-1.5 text-xs text-white hover:bg-white/10"
                    >
                      <Link2 className="h-3.5 w-3.5" /> Resolve
                    </button>

                    {resolvedResult && (
                      <div className="w-full rounded-xl border border-indigo-500/30 bg-indigo-950/30 p-3 font-mono text-[11px] text-indigo-200">
                        Canonical ID: {resolvedResult.canonical_id ?? "unmapped"} · IDs:{" "}
                        {JSON.stringify(resolvedResult.media_ids || {})}
                      </div>
                    )}
                  </form>

                  <form onSubmit={handleSaveMediaMapping} className="space-y-3">
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <InputField label="Media Type (ANIME/MANGA)" value={mapType} onChange={setMapType} />
                      <InputField label="AniList ID" value={mapAL} onChange={setMapAL} />
                      <InputField label="MAL ID" value={mapMAL} onChange={setMapMAL} />
                      <InputField label="SIMKL ID" value={mapSimkl} onChange={setMapSimkl} />
                    </div>
                    <button
                      type="submit"
                      className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
                    >
                      <Activity className="h-3.5 w-3.5" /> Upsert Media Mapping
                    </button>
                  </form>
                </Card>

                <Card title="Database Backups" subtitle="Export complete comment archive with votes and labels">
                  <button
                    type="button"
                    onClick={() => void handleDownloadBackup()}
                    className="inline-flex items-center gap-2 rounded-xl border border-white/15 bg-white/5 px-4 py-2.5 text-sm font-medium text-white hover:bg-white/10"
                  >
                    <Download className="h-4 w-4" /> Download Full Comments CSV Backup
                  </button>
                </Card>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
