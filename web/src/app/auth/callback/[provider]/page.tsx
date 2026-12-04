"use client";

import React, { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Loader2, AlertTriangle, ArrowLeft } from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import type { AuthSessionResponse, UserProfile } from "@/lib/types";

function OAuthCallbackInner() {
  const params = useParams<{ provider: string }>();
  const search = useSearchParams();
  const router = useRouter();
  const { setSession, setUserDirect } = useAuth();
  const [status, setStatus] = useState("Exchanging OAuth authorization code...");
  const [error, setError] = useState<string | null>(null);
  const [discordHint, setDiscordHint] = useState(false);

  useEffect(() => {
    const provider = String(params?.provider || "").toLowerCase();
    const code = search.get("code") || "";
    const state =
      search.get("state") ||
      (typeof window !== "undefined" ? window.sessionStorage.getItem(`commentum_oauth_state_${provider}`) || "" : "");
    const oauthErr = search.get("error_description") || search.get("error") || "";

    if (oauthErr) {
      setError(`Provider returned error: ${oauthErr}`);
      return;
    }
    if (!code || !state) {
      setError("Missing OAuth authorization code or state.");
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const redirectUri = `${window.location.origin}/auth/callback/${provider}`;
        const res = await apiFetch<
          AuthSessionResponse | { success: boolean; linked?: number; user: UserProfile }
        >(`/v1/oauth/${provider}/callback`, {
          method: "POST",
          body: JSON.stringify({ code, state, redirect_uri: redirectUri }),
        });
        if (cancelled) return;

        window.sessionStorage.removeItem(`commentum_oauth_state_${provider}`);

        if ("access_token" in res && res.access_token) {
          setSession(res as AuthSessionResponse);
          setStatus("Signed in! Redirecting to dashboard...");
        } else if (res.user) {
          setUserDirect(res.user);
          setStatus(`Connected ${provider.toUpperCase()}! Returning to workspace...`);
        }
        router.replace("/");
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.code === "discord_not_linked") {
          setDiscordHint(true);
        }
        setError(err instanceof Error ? err.message : "OAuth sign-in failed");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [params, search, router, setSession, setUserDirect]);

  return (
    <main className="mx-auto flex min-h-screen max-w-lg items-center justify-center px-4">
      <div className="w-full rounded-3xl border border-white/10 bg-slate-900/80 p-7 text-center shadow-2xl backdrop-blur-xl">
        {!error ? (
          <div className="space-y-3">
            <Loader2 className="mx-auto h-9 w-9 animate-spin text-indigo-400" />
            <h1 className="text-lg font-semibold text-white">Completing Authentication</h1>
            <p className="text-sm text-slate-400">{status}</p>
          </div>
        ) : (
          <div className="space-y-4">
            <AlertTriangle className="mx-auto h-10 w-10 text-amber-400" />
            <h1 className="text-lg font-semibold text-white">
              {discordHint ? "Discord Account Not Linked Yet" : "Sign-In Failed"}
            </h1>
            <p className="text-sm text-slate-300">{error}</p>
            <div className="flex flex-wrap justify-center gap-3 pt-2">
              <Link
                href="/login"
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
              >
                <ArrowLeft className="h-4 w-4" />
                Back to Sign In
              </Link>
              <Link
                href="/"
                className="inline-flex items-center rounded-xl border border-white/15 bg-white/5 px-4 py-2 text-sm text-slate-200 hover:bg-white/10"
              >
                Dashboard
              </Link>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}

export default function OAuthCallbackPage() {
  return (
    <Suspense
      fallback={
        <main className="mx-auto flex min-h-screen max-w-lg items-center justify-center px-4">
          <div className="w-full rounded-3xl border border-white/10 bg-slate-900/80 p-7 text-center shadow-2xl">
            <Loader2 className="mx-auto h-9 w-9 animate-spin text-indigo-400" />
            <p className="mt-3 text-sm text-slate-400">Loading callback...</p>
          </div>
        </main>
      }
    >
      <OAuthCallbackInner />
    </Suspense>
  );
}
