"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  Activity,
  Award,
  Bell,
  BookOpen,
  Bot,
  Code2,
  Crown,
  FileCheck2,
  Flag,
  KeyRound,
  Layers,
  Loader2,
  LogIn,
  LogOut,
  Megaphone,
  Menu,
  MessageSquare,
  ScrollText,
  Settings,
  Shield,
  Sparkles,
  Trophy,
  User,
  Users,
  X,
} from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import { UserWorkspace, type UserSection } from "@/components/UserWorkspace";
import { DeveloperWorkspace } from "@/components/DeveloperWorkspace";
import { ModerationWorkspace, type ModSection } from "@/components/ModerationWorkspace";
import { AdminOwnerWorkspace, type AdminSection } from "@/components/AdminOwnerWorkspace";
import { RolePills } from "@/components/UI";
import { roleLabel } from "@/lib/types";

type SectionId = UserSection | "dev-apps" | ModSection | AdminSection;

interface NavItem {
  id: SectionId;
  label: string;
  icon: React.ReactNode;
  badge?: number;
}

interface NavGroup {
  title: string;
  items: NavItem[];
}

export default function HomePage() {
  const { user, loading, logout } = useAuth();
  const [section, setSection] = useState<SectionId>("overview");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [unreadNotifications, setUnreadNotifications] = useState(0);

  // Sync section from URL query parameter (?section=...) cleanly without useSearchParams SSR suspense traps
  useEffect(() => {
    const readSectionFromURL = () => {
      if (typeof window === "undefined") return;
      const params = new URLSearchParams(window.location.search);
      const raw = params.get("section") as SectionId | null;
      if (raw) setSection(raw);
    };
    readSectionFromURL();
    window.addEventListener("popstate", readSectionFromURL);
    return () => window.removeEventListener("popstate", readSectionFromURL);
  }, []);

  // Poll/fetch unread notification badge when signed in
  useEffect(() => {
    if (!user) return;
    let active = true;
    const fetchUnread = async () => {
      try {
        const res = await apiFetch<{ unread_count: number }>("/v1/notifications/unread");
        if (active && typeof res.unread_count === "number") {
          setUnreadNotifications(res.unread_count);
        }
      } catch {
        // ignore transient badge fetch error
      }
    };
    void fetchUnread();
    const timer = window.setInterval(fetchUnread, 60000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [user, section]);

  const navGroups = useMemo<NavGroup[]>(() => {
    if (!user) return [];
    const groups: NavGroup[] = [
      {
        title: "Account",
        items: [
          { id: "overview", label: "Overview & Links", icon: <User className="h-4 w-4" /> },
          { id: "comments", label: "My Comments", icon: <MessageSquare className="h-4 w-4" /> },
          {
            id: "notifications",
            label: "Notifications",
            icon: <Bell className="h-4 w-4" />,
            badge: unreadNotifications > 0 ? unreadNotifications : undefined,
          },
          { id: "customizations", label: "Customizations", icon: <Sparkles className="h-4 w-4" /> },
          { id: "leaderboard", label: "Points & Leaderboard", icon: <Trophy className="h-4 w-4" /> },
          { id: "announcements", label: "Announcements", icon: <Megaphone className="h-4 w-4" /> },
          { id: "requests", label: "Requests & Keys", icon: <Award className="h-4 w-4" /> },
        ],
      },
    ];

    if (user.is_app_owner === 1 || user.is_owner === 1 || user.is_super_admin === 1) {
      groups.push({
        title: "Developer",
        items: [{ id: "dev-apps", label: "Developer Apps", icon: <Code2 className="h-4 w-4" /> }],
      });
    }

    if (user.is_mod === 1 || user.is_admin === 1 || user.is_super_admin === 1 || user.is_owner === 1) {
      groups.push({
        title: "Moderation",
        items: [
          { id: "mod-reports", label: "Reports Queue", icon: <Flag className="h-4 w-4" /> },
          { id: "mod-comments", label: "Comments Explorer", icon: <MessageSquare className="h-4 w-4" /> },
          { id: "mod-users", label: "User Lookup", icon: <Shield className="h-4 w-4" /> },
          { id: "mod-logs", label: "Moderation Logs", icon: <ScrollText className="h-4 w-4" /> },
        ],
      });
    }

    if (user.is_admin === 1 || user.is_super_admin === 1 || user.is_owner === 1) {
      const adminItems: NavItem[] = [
        { id: "admin-overview", label: "System Overview", icon: <Activity className="h-4 w-4" /> },
        { id: "admin-requests", label: "Access Requests", icon: <FileCheck2 className="h-4 w-4" /> },
        { id: "admin-apps", label: "All Apps Registry", icon: <KeyRound className="h-4 w-4" /> },
        { id: "admin-users", label: "Users & Roles", icon: <Users className="h-4 w-4" /> },
        { id: "admin-announcements", label: "Announcements Studio", icon: <Megaphone className="h-4 w-4" /> },
        { id: "admin-discord", label: "Discord Servers", icon: <Bot className="h-4 w-4" /> },
      ];
      if (user.is_owner === 1 || user.is_super_admin === 1) {
        adminItems.push({
          id: "owner-settings",
          label: "Settings & Backup",
          icon: <Settings className="h-4 w-4" />,
        });
      }
      groups.push({
        title: user.is_owner === 1 ? "Owner Control" : "Admin Ops",
        items: adminItems,
      });
    }

    return groups;
  }, [user, unreadNotifications]);

  const allAllowedIds = useMemo(() => {
    const ids = new Set<SectionId>();
    for (const g of navGroups) {
      for (const item of g.items) ids.add(item.id);
    }
    return ids;
  }, [navGroups]);

  const activeSection: SectionId = allAllowedIds.has(section) ? section : "overview";

  const selectSection = (next: SectionId) => {
    setSection(next);
    setMobileMenuOpen(false);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.set("section", next);
      window.history.replaceState({}, "", url.toString());
    }
  };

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
              className="inline-flex items-center gap-2 rounded-2xl border border-white/15 bg-white/5 px-6 py-3 text-sm font-medium text-slate-200 hover:bg-white/10"
            >
              <BookOpen className="h-4 w-4" /> API Documentation
            </Link>
          </div>
        </div>
      </main>
    );
  }

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between p-4">
      <div className="space-y-6">
        <div className="flex items-center justify-between px-2">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-indigo-400/35 bg-indigo-500/20">
              <Layers className="h-4 w-4 text-indigo-300" />
            </div>
            <div>
              <div className="text-sm font-bold text-white">Commentum</div>
              <div className="text-[11px] text-slate-400">{roleLabel(user)} Portal</div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            className="rounded-lg p-1 text-slate-400 hover:bg-white/5 hover:text-white lg:hidden"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <nav className="space-y-5">
          {navGroups.map((group) => (
            <div key={group.title}>
              <div className="mb-1.5 px-2.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                {group.title}
              </div>
              <div className="space-y-1">
                {group.items.map((item) => {
                  const isActive = activeSection === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => selectSection(item.id)}
                      className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs font-medium transition ${
                        isActive
                          ? "bg-indigo-600 text-white shadow-lg shadow-indigo-500/20"
                          : "text-slate-300 hover:bg-white/5 hover:text-white"
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        {item.icon}
                        <span>{item.label}</span>
                      </span>
                      {item.badge !== undefined && (
                        <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
                          {item.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
      </div>

      <div className="mt-6 space-y-2 border-t border-white/10 pt-4">
        <Link
          href="/docs"
          className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-slate-300 hover:bg-white/10 hover:text-white"
        >
          <BookOpen className="h-3.5 w-3.5" /> API Documentation
        </Link>
        <div className="rounded-xl border border-white/10 bg-slate-900/80 p-3">
          <div className="flex items-center gap-3">
            <div className="relative h-9 w-9 shrink-0">
              {user.avatar_url ? (
                <img
                  src={user.avatar_url}
                  alt={user.username}
                  className="h-9 w-9 rounded-full border border-white/15 object-cover"
                />
              ) : (
                <div className="flex h-9 w-9 items-center justify-center rounded-full bg-indigo-500/20 text-xs font-bold text-indigo-200">
                  {user.username.slice(0, 2).toUpperCase()}
                </div>
              )}
              {user.customizations?.avatar_decoration && (
                <img
                  src={user.customizations.avatar_decoration}
                  alt=""
                  className="pointer-events-none absolute -inset-1 h-11 w-11 object-contain"
                />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                {user.is_owner === 1 && <Crown className="h-3.5 w-3.5 shrink-0 text-amber-400" />}
                <span className="truncate text-xs font-semibold text-white">{user.username}</span>
              </div>
              <div className="text-[11px] text-slate-400">
                ID #{user.id} · {user.primary_tracker.toUpperCase()}
              </div>
            </div>
          </div>
          <div className="mt-2.5">
            <RolePills user={user} />
          </div>
        </div>
      </div>
    </div>
  );

  const isUserSection =
    activeSection === "overview" ||
    activeSection === "comments" ||
    activeSection === "notifications" ||
    activeSection === "customizations" ||
    activeSection === "leaderboard" ||
    activeSection === "announcements" ||
    activeSection === "requests";

  const isModSection =
    activeSection === "mod-reports" ||
    activeSection === "mod-comments" ||
    activeSection === "mod-users" ||
    activeSection === "mod-logs";

  const isAdminSection =
    activeSection === "admin-overview" ||
    activeSection === "admin-requests" ||
    activeSection === "admin-apps" ||
    activeSection === "admin-users" ||
    activeSection === "admin-announcements" ||
    activeSection === "admin-discord" ||
    activeSection === "owner-settings";

  return (
    <div className="flex min-h-screen bg-slate-950 text-slate-100">
      {/* Desktop Left Sidebar */}
      <aside className="hidden lg:block lg:w-64 lg:shrink-0 border-r border-white/10 bg-slate-950/90">
        <div className="sticky top-0 h-screen overflow-y-auto">{sidebarContent}</div>
      </aside>

      {/* Mobile Drawer Sidebar */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-sm"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 h-full w-72 overflow-y-auto border-r border-white/10 bg-slate-950">
            {sidebarContent}
          </aside>
        </div>
      )}

      {/* Main Content Workspace */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex items-center justify-between border-b border-white/10 bg-slate-950/85 px-4 py-3 backdrop-blur-xl sm:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="rounded-xl border border-white/10 bg-white/5 p-2 text-slate-300 hover:bg-white/10 lg:hidden"
              aria-label="Open navigation menu"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="text-xs font-medium text-slate-400">
              Commentum Portal <span className="mx-1.5 text-slate-600">/</span>
              <span className="font-semibold text-white">
                {navGroups.flatMap((g) => g.items).find((i) => i.id === activeSection)?.label || "Dashboard"}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => selectSection("overview")}
              className="hidden sm:flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-slate-200 hover:bg-white/10"
            >
              {user.avatar_url ? (
                <img src={user.avatar_url} alt={user.username} className="h-5 w-5 rounded-full object-cover" />
              ) : (
                <User className="h-3.5 w-3.5 text-slate-400" />
              )}
              <span className="font-medium text-white">{user.username}</span>
              <span className="text-[11px] text-slate-400">· {roleLabel(user)}</span>
            </button>
            <button
              type="button"
              onClick={() => void logout()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-white/10 hover:text-white"
            >
              <LogOut className="h-3.5 w-3.5" /> Sign Out
            </button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-8">
          {isUserSection && <UserWorkspace section={activeSection as UserSection} />}
          {activeSection === "dev-apps" && <DeveloperWorkspace />}
          {isModSection && <ModerationWorkspace section={activeSection as ModSection} />}
          {isAdminSection && <AdminOwnerWorkspace section={activeSection as AdminSection} />}
        </main>
      </div>
    </div>
  );
}
