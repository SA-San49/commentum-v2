"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  Code2,
  Crown,
  Loader2,
  LogIn,
  LogOut,
  Shield,
  Sparkles,
  User,
} from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { UserWorkspace } from "@/components/UserWorkspace";
import { DeveloperWorkspace } from "@/components/DeveloperWorkspace";
import { ModerationWorkspace } from "@/components/ModerationWorkspace";
import { AdminOwnerWorkspace } from "@/components/AdminOwnerWorkspace";
import { RolePills } from "@/components/UI";
import { roleLabel } from "@/lib/types";

type TabId = "user" | "developer" | "moderation" | "admin";

export default function HomePage() {
  const { user, loading, logout } = useAuth();
  const [activeTab, setActiveTab] = useState<TabId>("user");

  const tabs = useMemo(() => {
    if (!user) return [];
    const list: Array<{ id: TabId; label: string; icon: React.ReactNode }> = [
      { id: "user", label: "My Account", icon: <User className="h-4 w-4" /> },
    ];
    if (user.is_app_owner === 1 || user.is_owner === 1 || user.is_super_admin === 1) {
      list.push({ id: "developer", label: "Developer Apps", icon: <Code2 className="h-4 w-4" /> });
    }
    if (user.is_mod === 1 || user.is_admin === 1 || user.is_super_admin === 1 || user.is_owner === 1) {
      list.push({ id: "moderation", label: "Moderation", icon: <Shield className="h-4 w-4" /> });
    }
    if (user.is_admin === 1 || user.is_super_admin === 1 || user.is_owner === 1) {
      list.push({
        id: "admin",
        label: user.is_owner === 1 ? "Owner Control Center" : "Admin Ops",
        icon: <Crown className="h-4 w-4" />,
      });
    }
    return list;
  }, [user]);

  useEffect(() => {
    if (tabs.length > 0 && !tabs.some((t) => t.id === activeTab)) {
      setActiveTab(tabs[0].id);
    }
  }, [tabs, activeTab]);

  if (loading) {
    return (
      <main className="flex min-h-screen items-center justify-center">
        <div className="flex items-center gap-3 text-slate-300">
          <Loader2 className="h-6 w-6 animate-spin text-indigo-400" />
          <span>Loading Commentum Portal...</span>
        </div>
      </main>
    );
  }

  if (!user) {
    return (
      <main className="mx-auto flex min-h-screen max-w-5xl flex-col justify-center px-6 py-16">
        <div className="rounded-3xl border border-white/10 bg-slate-900/75 p-10 shadow-2xl backdrop-blur-xl">
          <div className="inline-flex items-center gap-2 rounded-full border border-indigo-400/30 bg-indigo-500/10 px-3 py-1 text-xs font-medium text-indigo-200">
            <Sparkles className="h-3.5 w-3.5" /> Commentum Portal
          </div>
          <h1 className="mt-4 text-4xl font-bold tracking-tight text-white">
            One portal for your Commentum identity, apps, and community
          </h1>
          <p className="mt-3 max-w-2xl text-base text-slate-300">
            Sign in with AniList, MyAnimeList, SIMKL, or a linked Discord account. Your dashboard adapts automatically based on your role—from standard user tools to developer API consoles, moderation queues, and full owner controls.
          </p>
          <div className="mt-7 flex flex-wrap gap-3">
            <Link
              href="/login"
              className="inline-flex items-center gap-2 rounded-2xl bg-indigo-600 px-6 py-3 text-sm font-semibold text-white hover:bg-indigo-500"
            >
              <LogIn className="h-4 w-4" /> Sign In to Portal
            </Link>
            <Link
              href="/docs"
              className="inline-flex items-center rounded-2xl border border-white/15 bg-white/5 px-6 py-3 text-sm font-medium text-slate-200 hover:bg-white/10"
            >
              API Documentation
            </Link>
          </div>
        </div>
      </main>
    );
  }

  return (
    <div className="min-h-screen">
      {/* Top Navbar */}
      <header className="sticky top-0 z-30 border-b border-white/10 bg-slate-950/80 backdrop-blur-xl">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-500/20 border border-indigo-400/35">
              <Sparkles className="h-4 w-4 text-indigo-300" />
            </div>
            <div>
              <div className="text-sm font-bold text-white">Commentum Portal</div>
              <div className="text-[11px] text-slate-400">{roleLabel(user)} View</div>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="hidden sm:block">
              <RolePills user={user} />
            </div>
            <button
              type="button"
              onClick={() => void logout()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-white/10 hover:text-white"
            >
              <LogOut className="h-3.5 w-3.5" /> Sign Out
            </button>
          </div>
        </div>

        {/* Role-Adaptive Tab Bar */}
        <div className="mx-auto flex max-w-7xl gap-1 overflow-x-auto px-4 pb-2.5 sm:px-6">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id)}
              className={`inline-flex shrink-0 items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition ${
                activeTab === t.id
                  ? "bg-indigo-600 text-white shadow-lg shadow-indigo-500/20"
                  : "text-slate-400 hover:bg-white/5 hover:text-white"
              }`}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        {activeTab === "user" && <UserWorkspace />}
        {activeTab === "developer" && <DeveloperWorkspace />}
        {activeTab === "moderation" && <ModerationWorkspace />}
        {activeTab === "admin" && <AdminOwnerWorkspace />}
      </main>
    </div>
  );
}
