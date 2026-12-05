"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  Bot,
  Edit3,
  ExternalLink,
  KeyRound,
  Megaphone,
  RefreshCw,
  Save,
  Server,
  Trash2,
} from "lucide-react";
import { apiFetch } from "@/lib/api";
import {
  BannerMessage,
  Card,
  CopyBox,
  InputField,
  PageHeader,
  SecretTokenField,
} from "@/components/UI";
import type { AnnouncementItem, ClientApp } from "@/lib/types";

const DISCORD_INVITE_URL =
  "https://discord.com/oauth2/authorize?client_id=1464283126510387488&permissions=8&integration_type=0&scope=bot";

type DevSubTab = "credentials" | "edit" | "discord" | "announcements";

interface SetupResult {
  guild_id: string;
  guild_name: string;
  mod_role_id: string;
  category_id: string;
  activity_channel_id: string;
  updates_channel_id: string;
  mod_channel_id: string;
}

export function DeveloperWorkspace() {
  const [apps, setApps] = useState<ClientApp[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [subTab, setSubTab] = useState<DevSubTab>("credentials");
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [setupResult, setSetupResult] = useState<SetupResult | null>(null);
  const [announcements, setAnnouncements] = useState<AnnouncementItem[]>([]);

  // Edit app fields
  const [name, setName] = useState("");
  const [platform, setPlatform] = useState("android");
  const [websiteUrl, setWebsiteUrl] = useState("");
  const [description, setDescription] = useState("");
  const [originsText, setOriginsText] = useState("");
  const [guildIdInput, setGuildIdInput] = useState("");

  // App announcement form
  const [annTitle, setAnnTitle] = useState("");
  const [annShort, setAnnShort] = useState("");
  const [annBody, setAnnBody] = useState("");

  const loadApps = useCallback(async () => {
    try {
      const res = await apiFetch<{ clients: ClientApp[] }>("/v1/developer/apps");
      const list = res.clients || [];
      setApps(list);
      if (list.length > 0 && !selectedId) {
        setSelectedId(list[0].id);
      }
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Failed to load developer apps" });
    }
  }, [selectedId]);

  const loadAnnouncements = useCallback(async () => {
    try {
      const res = await apiFetch<{ announcements: AnnouncementItem[] }>("/v1/announcements?status=all&limit=50");
      setAnnouncements(res.announcements || []);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadApps();
    void loadAnnouncements();
  }, [loadApps, loadAnnouncements]);

  const currentApp = apps.find((a) => a.id === selectedId) || apps[0] || null;

  useEffect(() => {
    if (!currentApp) return;
    setName(currentApp.name || "");
    setPlatform(currentApp.platform || "other");
    setWebsiteUrl(currentApp.website_url || "");
    setDescription(currentApp.description || "");
    setOriginsText((currentApp.allowed_origins || []).join(", "));
  }, [currentApp]);

  const handleSaveApp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentApp) return;
    setNotice(null);
    try {
      const origins = originsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await apiFetch<{ client: ClientApp }>(`/v1/developer/apps/${currentApp.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: name.trim(),
          platform,
          website_url: websiteUrl.trim(),
          description: description.trim(),
          allowed_origins: origins,
        }),
      });
      setApps((prev) =>
        prev.map((a) =>
          a.id === currentApp.id ? { ...res.client, api_token: a.api_token } : a
        )
      );
      setNotice({ type: "success", text: "App configuration saved." });
      setSubTab("credentials");
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Update failed" });
    }
  };

  const handleRotateToken = async () => {
    if (!currentApp) return;
    if (!window.confirm(`Rotate X-Api-Token for "${currentApp.name}"? Existing requests using the old token will fail immediately.`)) {
      return;
    }
    setNotice(null);
    try {
      const res = await apiFetch<{ api_token: string; app: ClientApp }>(
        `/v1/developer/apps/${currentApp.id}/rotate-token`,
        { method: "POST" }
      );
      setApps((prev) =>
        prev.map((a) =>
          a.id === currentApp.id ? { ...res.app, api_token: res.api_token } : a
        )
      );
      setNotice({ type: "success", text: "Fresh X-Api-Token generated! Use Show/Copy below." });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Rotation failed" });
    }
  };

  const handleDiscordSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentApp || !guildIdInput.trim()) return;
    setNotice(null);
    try {
      const res = await apiFetch<{ setup: SetupResult }>(`/v1/developer/apps/${currentApp.id}/discord-setup`, {
        method: "POST",
        body: JSON.stringify({ guild_id: guildIdInput.trim() }),
      });
      setSetupResult(res.setup);
      setNotice({
        type: "success",
        text: `Configured Commentum Mod role and 3 log channels in ${res.setup.guild_name}!`,
      });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Discord setup failed" });
    }
  };

  const handlePublishAppAnnouncement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentApp) return;
    setNotice(null);
    try {
      const created = await apiFetch<{ announcement: { id: number } }>("/v1/announcements", {
        method: "POST",
        body: JSON.stringify({
          global: 0,
          client_id: currentApp.id,
          title: annTitle.trim(),
          short_description: annShort.trim(),
          full_content: annBody.trim(),
          category: "update",
          priority: 1,
        }),
      });
      if (created.announcement?.id) {
        await apiFetch(`/v1/announcements/${created.announcement.id}/publish`, { method: "POST" });
      }
      setAnnTitle("");
      setAnnShort("");
      setAnnBody("");
      setNotice({ type: "success", text: `Published announcement for ${currentApp.name}!` });
      void loadAnnouncements();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Announcement failed" });
    }
  };

  const handleDeleteAnnouncement = async (id: number) => {
    try {
      await apiFetch(`/v1/announcements/${id}`, { method: "DELETE" });
      void loadAnnouncements();
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Delete failed" });
    }
  };

  if (apps.length === 0) {
    return (
      <div className="space-y-5">
        <PageHeader title="Developer Apps" description="Manage approved Commentum apps, API tokens, and Discord server logs" />
        <Card>
          <p className="text-sm text-slate-400">
            You don&apos;t have an approved app yet. Submit an app request under <strong>Requests</strong>, and once approved your API credentials and Discord setup tools will appear here.
          </p>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Developer Apps"
        description="Inspect API credentials, configure allowed origins, and set up Discord server logging"
      />

      {notice && <BannerMessage type={notice.type} message={notice.text} onClose={() => setNotice(null)} />}

      {/* App selector */}
      <div className="flex flex-wrap gap-2">
        {apps.map((a) => (
          <button
            key={a.id}
            type="button"
            onClick={() => setSelectedId(a.id)}
            className={`rounded-xl border px-4 py-2 text-sm font-medium transition ${
              currentApp?.id === a.id
                ? "border-indigo-400 bg-indigo-500/20 text-white"
                : "border-white/10 bg-slate-900/60 text-slate-300 hover:text-white"
            }`}
          >
            {a.name} <span className="ml-1 text-xs opacity-70">({a.slug})</span>
          </button>
        ))}
      </div>

      {currentApp && (
        <div className="space-y-5">
          {/* Sub-tabs inside selected app */}
          <div className="flex flex-wrap gap-2 border-b border-white/10 pb-3">
            {(
              [
                { id: "credentials", label: "Overview & API Token", icon: <KeyRound className="h-3.5 w-3.5" /> },
                { id: "edit", label: "Edit App Settings", icon: <Edit3 className="h-3.5 w-3.5" /> },
                { id: "discord", label: "Discord Auto-Setup", icon: <Server className="h-3.5 w-3.5" /> },
                { id: "announcements", label: "App Announcements", icon: <Megaphone className="h-3.5 w-3.5" /> },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setSubTab(t.id)}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition ${
                  subTab === t.id ? "bg-indigo-600 text-white" : "bg-white/5 text-slate-300 hover:bg-white/10"
                }`}
              >
                {t.icon}
                {t.label}
              </button>
            ))}
          </div>

          {subTab === "credentials" && (
            <Card
              title={currentApp.name}
              subtitle={`App #${currentApp.id} · Platform: ${currentApp.platform.toUpperCase()} · Status: ${currentApp.status} · Rate Limit: ${currentApp.rate_limit_rpm.toLocaleString()} RPM`}
              action={
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setSubTab("edit")}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-white hover:bg-white/10"
                  >
                    <Edit3 className="h-3.5 w-3.5" /> Edit
                  </button>
                  <button
                    type="button"
                    onClick={handleRotateToken}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-amber-400/35 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/25"
                  >
                    <RefreshCw className="h-3.5 w-3.5" /> Rotate Token
                  </button>
                </div>
              }
            >
              <div className="space-y-4">
                <SecretTokenField
                  label="X-Api-Token (Keep private in server/app config)"
                  token={currentApp.api_token}
                  fallbackPreview={currentApp.token_preview}
                />

                <div className="grid gap-3 md:grid-cols-2">
                  <CopyBox label="App Slug" value={currentApp.slug} />
                  <div className="rounded-xl border border-white/10 bg-slate-950/60 p-3 text-xs">
                    <div className="mb-1 text-[11px] font-medium uppercase tracking-wider text-slate-400">Website URL</div>
                    <div className="text-slate-200">{currentApp.website_url || "Not set"}</div>
                  </div>
                </div>

                <div className="rounded-xl border border-white/10 bg-slate-950/60 p-3 text-xs">
                  <div className="mb-1 text-[11px] font-medium uppercase tracking-wider text-slate-400">Description</div>
                  <div className="text-slate-200">{currentApp.description || "No description set."}</div>
                </div>

                <div className="rounded-xl border border-white/10 bg-slate-950/60 p-3 text-xs">
                  <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wider text-slate-400">Allowed Origins</div>
                  {currentApp.allowed_origins?.length ? (
                    <div className="flex flex-wrap gap-1.5">
                      {currentApp.allowed_origins.map((orig) => (
                        <span key={orig} className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-slate-200">
                          {orig}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="text-slate-400">Any origin / mobile native client</span>
                  )}
                </div>
              </div>
            </Card>
          )}

          {subTab === "edit" && (
            <Card title={`Edit Configuration — ${currentApp.name}`} subtitle="Update app metadata and CORS allowed origins">
              <form onSubmit={handleSaveApp} className="space-y-3.5">
                <div className="grid gap-3 sm:grid-cols-2">
                  <InputField label="App Name" value={name} onChange={setName} required />
                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-slate-300">Platform</span>
                    <select
                      value={platform}
                      onChange={(e) => setPlatform(e.target.value)}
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
                </div>
                <InputField label="Website URL" value={websiteUrl} onChange={setWebsiteUrl} placeholder="https://commentum.duckdns.org" />
                <InputField label="Description" value={description} onChange={setDescription} placeholder="Describe your client app" />
                <InputField
                  label="Allowed Origins (comma-separated)"
                  value={originsText}
                  onChange={setOriginsText}
                  placeholder="https://example.com, http://localhost:3000"
                />
                <div className="flex gap-2">
                  <button
                    type="submit"
                    className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
                  >
                    <Save className="h-4 w-4" /> Save Changes
                  </button>
                  <button
                    type="button"
                    onClick={() => setSubTab("credentials")}
                    className="rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-sm text-slate-300 hover:bg-white/10"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </Card>
          )}

          {subTab === "discord" && (
            <Card
              title="Discord Server Auto-Setup"
              subtitle="Step 1: Invite bot as Administrator · Step 2: Run auto-setup below"
            >
              <div className="space-y-4">
                <a
                  href={DISCORD_INVITE_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-indigo-400/40 bg-indigo-500/20 px-4 py-2.5 text-sm font-semibold text-indigo-100 hover:bg-indigo-500/30"
                >
                  <Bot className="h-4 w-4" /> Step 1: Invite Commentum Bot to Server
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>

                <form onSubmit={handleDiscordSetup} className="space-y-3">
                  <InputField
                    label="Step 2: Discord Server ID (Guild ID)"
                    value={guildIdInput}
                    onChange={setGuildIdInput}
                    placeholder="Enable Discord Developer Mode -> Copy Server ID"
                    required
                  />
                  <button
                    type="submit"
                    className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500"
                  >
                    <Server className="h-4 w-4" /> Auto-Create Mod Role & 3 Log Channels
                  </button>
                </form>

                {setupResult && (
                  <div className="space-y-1 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-100">
                    <div className="font-semibold">Configured: {setupResult.guild_name}</div>
                    <div>Commentum Mod Role ID: {setupResult.mod_role_id}</div>
                    <div>#comment-feed: {setupResult.activity_channel_id}</div>
                    <div>#comment-update: {setupResult.updates_channel_id}</div>
                    <div>#comment-mod (private): {setupResult.mod_channel_id}</div>
                  </div>
                )}
              </div>
            </Card>
          )}

          {subTab === "announcements" && (
            <div className="grid gap-6 lg:grid-cols-2">
              <Card title="Publish App Announcement" subtitle={`Scoped to ${currentApp.name}`}>
                <form onSubmit={handlePublishAppAnnouncement} className="space-y-3">
                  <InputField label="Title" value={annTitle} onChange={setAnnTitle} placeholder="Release update" required />
                  <InputField label="Short Summary" value={annShort} onChange={setAnnShort} placeholder="One-line summary" required />
                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-slate-300">Full Content (Markdown)</span>
                    <textarea
                      rows={4}
                      value={annBody}
                      onChange={(e) => setAnnBody(e.target.value)}
                      className="w-full rounded-xl border border-white/10 bg-slate-950/75 px-3 py-2 text-sm text-white"
                      placeholder="Changelog or notice for your users..."
                    />
                  </label>
                  <button
                    type="submit"
                    className="inline-flex items-center gap-2 rounded-xl bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500"
                  >
                    <Megaphone className="h-4 w-4" /> Publish Announcement
                  </button>
                </form>
              </Card>

              <Card title="Existing Announcements" subtitle={`${announcements.length} item(s)`}>
                <div className="max-h-96 space-y-2.5 overflow-y-auto pr-1 text-xs">
                  {announcements.map((a) => (
                    <div key={a.id} className="flex items-start justify-between gap-2 rounded-xl border border-white/10 bg-slate-950/60 p-3">
                      <div>
                        <div className="font-semibold text-white">{a.title}</div>
                        <div className="text-slate-400">
                          {a.status} · {a.category} · {a.view_count ?? 0} views
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleDeleteAnnouncement(a.id)}
                        className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-1.5 text-rose-300 hover:bg-rose-500/20"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </Card>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
