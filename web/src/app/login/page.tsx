"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight, KeyRound, ShieldCheck, Sparkles } from "lucide-react";
import { apiFetch, startOAuthFlow } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import { BannerMessage, InputField } from "@/components/UI";
import type { AuthSessionResponse } from "@/lib/types";

const PROVIDERS = [
  {
    id: "anilist" as const,
    name: "AniList",
    desc: "Recommended primary anime & manga account",
    badge: "AL",
    accent: "from-sky-500/25 to-blue-600/20 border-sky-400/35 hover:border-sky-400",
  },
  {
    id: "mal" as const,
    name: "MyAnimeList",
    desc: "Sign in with MAL OAuth2 + PKCE",
    badge: "MAL",
    accent: "from-indigo-500/25 to-violet-600/20 border-indigo-400/35 hover:border-indigo-400",
  },
  {
    id: "simkl" as const,
    name: "SIMKL",
    desc: "Sign in via SIMKL connected account",
    badge: "SK",
    accent: "from-amber-500/20 to-orange-600/20 border-amber-400/35 hover:border-amber-400",
  },
  {
    id: "discord" as const,
    name: "Discord",
    desc: "For users who already linked Discord to Commentum",
    badge: "DC",
    accent: "from-fuchsia-500/20 to-indigo-600/25 border-fuchsia-400/35 hover:border-fuchsia-400",
  },
];

export default function LoginPage() {
  const { user, loading, setSession } = useAuth();
  const router = useRouter();
  const [busyProvider, setBusyProvider] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [showManual, setShowManual] = useState(false);
  const [tracker, setTracker] = useState<"anilist" | "mal" | "simkl">("anilist");
  const [token, setToken] = useState("");

  useEffect(() => {
    if (!loading && user) {
      router.replace("/");
    }
  }, [loading, user, router]);

  const handleOAuth = async (provider: "anilist" | "mal" | "simkl" | "discord") => {
    setError("");
    setBusyProvider(provider);
    try {
      await startOAuthFlow(provider);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to start OAuth flow");
      setBusyProvider(null);
    }
  };

  const handleTokenLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setBusyProvider("manual");
    try {
      const session = await apiFetch<AuthSessionResponse>("/v1/auth/login", {
        method: "POST",
        auth: false,
        body: JSON.stringify({ tracker, access_token: token.trim() }),
      });
      setSession(session);
      router.replace("/");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Token login failed");
    } finally {
      setBusyProvider(null);
    }
  };

  return (
    <main className="mx-auto flex min-h-screen max-w-4xl flex-col justify-center px-4 py-12">
      <div className="mb-8 flex items-center justify-between">
        <Link href="/" className="flex items-center gap-2.5 text-white">
          <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-indigo-500/20 border border-indigo-400/40">
            <Sparkles className="h-5 w-5 text-indigo-300" />
          </div>
          <div>
            <div className="text-lg font-bold tracking-tight">Commentum</div>
            <div className="text-xs text-slate-400">Commentum Portal</div>
          </div>
        </Link>
        <Link href="/docs" className="text-xs text-slate-400 hover:text-white">
          API Docs ↗
        </Link>
      </div>

      <div className="rounded-3xl border border-white/10 bg-slate-900/75 p-7 shadow-2xl shadow-black/40 backdrop-blur-xl">
        <div className="mb-6">
          <div className="inline-flex items-center gap-1.5 rounded-full border border-indigo-400/30 bg-indigo-500/10 px-3 py-1 text-xs font-medium text-indigo-200">
            <ShieldCheck className="h-3.5 w-3.5" />
            Role-Adaptive Portal
          </div>
          <h1 className="mt-3 text-2xl font-bold text-white">Sign in to Commentum</h1>
          <p className="mt-1 text-sm text-slate-400">
            Log in with any connected provider. Your dashboard automatically adapts to your role (Owner, Admin, Moderator, App Developer, or User).
          </p>
        </div>

        {error && (
          <div className="mb-5">
            <BannerMessage type="error" message={error} onClose={() => setError("")} />
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          {PROVIDERS.map((p) => (
            <button
              key={p.id}
              type="button"
              disabled={busyProvider !== null}
              onClick={() => handleOAuth(p.id)}
              className={`group flex items-center justify-between rounded-2xl border bg-gradient-to-br p-4 text-left transition ${p.accent} disabled:opacity-60`}
            >
              <div className="flex items-center gap-3.5">
                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-950/80 text-xs font-bold text-white border border-white/10">
                  {p.badge}
                </span>
                <div>
                  <div className="font-semibold text-white">{p.name}</div>
                  <div className="text-xs text-slate-300/80">{p.desc}</div>
                </div>
              </div>
              <ArrowRight className="h-4 w-4 text-slate-300 transition group-hover:translate-x-0.5" />
            </button>
          ))}
        </div>

        <div className="mt-6 border-t border-white/10 pt-5">
          <button
            type="button"
            onClick={() => setShowManual((v) => !v)}
            className="inline-flex items-center gap-2 text-xs font-medium text-slate-400 hover:text-white"
          >
            <KeyRound className="h-3.5 w-3.5" />
            {showManual ? "Hide direct tracker token login" : "Already have an AniList / MAL / SIMKL access token? Sign in with token"}
          </button>

          {showManual && (
            <form onSubmit={handleTokenLogin} className="mt-4 space-y-3 rounded-2xl border border-white/10 bg-slate-950/60 p-4">
              <div className="flex gap-2">
                {(["anilist", "mal", "simkl"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setTracker(t)}
                    className={`rounded-lg px-3 py-1.5 text-xs font-semibold uppercase ${
                      tracker === t ? "bg-indigo-500 text-white" : "bg-white/5 text-slate-400 hover:text-white"
                    }`}
                  >
                    {t}
                  </button>
                ))}
              </div>
              <InputField
                label="Tracker Access Token"
                value={token}
                onChange={setToken}
                type="password"
                placeholder="Paste OAuth access token from your tracker client"
                required
              />
              <button
                type="submit"
                disabled={busyProvider !== null || !token.trim()}
                className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {busyProvider === "manual" ? "Verifying..." : "Sign In With Token"}
              </button>
            </form>
          )}
        </div>
      </div>
    </main>
  );
}
