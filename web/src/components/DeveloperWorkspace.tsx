"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Bot, ExternalLink, KeyRound, Megaphone, RefreshCw, Save, Server } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { BannerMessage, Card, CopyBox, InputField } from "@/components/UI";
import type { ClientApp } from "@/lib/types";

const DISCORD_INVITE_URL =
  "https://discord.com/oauth2/authorize?client_id=1464283126510387488&permissions=8&integration_type=0&scope=bot";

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
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [rotatedToken, setRotatedToken] = useState<string>("");
  const [setupResult, setSetupResult] = useState<SetupResult | null>(null);

  // Edit app fields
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

  useEffect(() => {
    void loadApps();
  }, [loadApps]);

  const currentApp = apps.find((a) => a.id === selectedId) || apps[0] || null;

  useEffect(() => {
    if (!currentApp) return;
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
          website_url: websiteUrl.trim(),
          description: description.trim(),
          allowed_origins: origins,
        }),
      });
      setApps((prev) => prev.map((a) => (a.id === currentApp.id ? res.client : a)));
      setNotice({ type: "success", text: "App configuration saved." });
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Update failed" });
    }
  };

  const handleRotateToken = async () => {
    if (!currentApp) return;
    setNotice(null);
    try {
      const res = await apiFetch<{ api_token: string; app: ClientApp }>(
        `/v1/developer/apps/${currentApp.id}/rotate-token`,
        { method: "POST" }
      );
      setRotatedToken(res.api_token);
      setApps((prev) => prev.map((a) => (a.id === currentApp.id ? res.app : a)));
      setNotice({ type: "success", text: "Fresh X-Api-Token generated! Store it securely right away." });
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
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : "Announcement failed" });
    }
  };

  if (apps.length === 0) {
    return (
      <Card title="Developer Console" subtitle="Manage approved Commentum apps and Discord server logs">
        <p className="text-sm text-slate-400">
          You don&apos;t have an approved app yet. Submit an app request from the User tab, and once approved your API keys & Discord setup wizard will appear here.
        </p>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {notice && <BannerMessage type={notice.type} message={notice.text} onClose={() => setNotice(null)} />}

      {rotatedToken && (
        <div className="rounded-2xl border border-amber-400/40 bg-amber-500/10 p-4 space-y-2">
          <div className="text-sm font-semibold text-amber-200">New X-Api-Token (shown once)</div>
          <CopyBox label="Header: X-Api-Token" value={rotatedToken} />
        </div>
      )}

      {/* App switcher */}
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
        <div className="grid gap-6 lg:grid-cols-2">
          <Card
            title={`App Settings — ${currentApp.name}`}
            subtitle={`Status: ${currentApp.status} · Rate limit: ${currentApp.rate_limit_rpm} RPM · Preview: ${currentApp.token_preview || "hidden"}`}
            action={
              <button
                type="button"
                onClick={handleRotateToken}
                className="inline-flex items-center gap-1.5 rounded-xl border border-amber-400/35 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/25"
              >
                <RefreshCw className="h-3.5 w-3.5" /> Rotate API Token
              </button>
            }
          >
            <form onSubmit={handleSaveApp} className="space-y-3">
              <CopyBox label="App Slug" value={currentApp.slug} />
              <InputField label="Website URL" value={websiteUrl} onChange={setWebsiteUrl} placeholder="https://example.com" />
              <InputField label="Description" value={description} onChange={setDescription} placeholder="Short app description" />
              <InputField
                label="Allowed Origins (comma-separated)"
                value={originsText}
                onChange={setOriginsText}
                placeholder="https://myapp.com, http://localhost:3000"
              />
              <button type="submit" className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">
                <Save className="h-4 w-4" /> Save App Config
              </button>
            </form>
          </Card>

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
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs space-y-1 text-emerald-100">
                  <div className="font-semibold">Configured: {setupResult.guild_name}</div>
                  <div>Commentum Mod Role ID: {setupResult.mod_role_id}</div>
                  <div>#comment-feed: {setupResult.activity_channel_id}</div>
                  <div>#comment-update: {setupResult.updates_channel_id}</div>
                  <div>#comment-mod (private): {setupResult.mod_channel_id}</div>
                </div>
              )}
            </div>
          </Card>

          <Card title="App Announcement" subtitle={`Publish update notes scoped to ${currentApp.name}`} className="lg:col-span-2">
            <form onSubmit={handlePublishAppAnnouncement} className="grid gap-3 md:grid-cols-2">
              <InputField label="Title" value={annTitle} onChange={setAnnTitle} placeholder="App v2.4 Released" required />
              <InputField label="Short Summary" value={annShort} onChange={setAnnShort} placeholder="One-line summary" required />
              <label className="block space-y-1.5 md:col-span-2">
                <span className="text-xs font-medium text-slate-300">Full Content (Markdown)</span>
                <textarea
                  rows={3}
                  value={annBody}
                  onChange={(e) => setAnnBody(e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-950/75 px-3 py-2 text-sm text-white"
                  placeholder="Changelog or notice for your users..."
                />
              </label>
              <div>
                <button type="submit" className="inline-flex items-center gap-2 rounded-xl bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500">
                  <Megaphone className="h-4 w-4" /> Publish App Announcement
                </button>
              </div>
            </form>
          </Card>
        </div>
      )}
    </div>
  );
}
