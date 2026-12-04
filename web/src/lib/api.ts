"use client";

import type { AuthSessionResponse } from "./types";

const ACCESS_TOKEN_KEY = "commentum_access_token";
const REFRESH_TOKEN_KEY = "commentum_refresh_token";

export class ApiError extends Error {
  status: number;
  code?: string;
  payload?: Record<string, unknown>;

  constructor(message: string, status: number, payload?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.payload = payload;
    if (payload && typeof payload.code === "string") {
      this.code = payload.code;
    }
  }
}

export function getApiBase(): string {
  return process.env.NEXT_PUBLIC_API_BASE || "";
}

export function getStoredTokens() {
  if (typeof window === "undefined") return { accessToken: null, refreshToken: null };
  return {
    accessToken: window.localStorage.getItem(ACCESS_TOKEN_KEY),
    refreshToken: window.localStorage.getItem(REFRESH_TOKEN_KEY),
  };
}

export function saveTokens(accessToken: string, refreshToken?: string | null) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(ACCESS_TOKEN_KEY, accessToken);
  if (refreshToken) {
    window.localStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
  }
}

export function clearTokens() {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(ACCESS_TOKEN_KEY);
  window.localStorage.removeItem(REFRESH_TOKEN_KEY);
}

let refreshPromise: Promise<string | null> | null = null;

async function refreshSessionToken(): Promise<string | null> {
  if (refreshPromise) return refreshPromise;
  const { refreshToken } = getStoredTokens();
  if (!refreshToken) return null;

  refreshPromise = (async () => {
    try {
      const res = await fetch(`${getApiBase()}/v1/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
      if (!res.ok) {
        clearTokens();
        return null;
      }
      const data = (await res.json()) as AuthSessionResponse;
      if (data.access_token) {
        saveTokens(data.access_token, data.refresh_token);
        return data.access_token;
      }
      return null;
    } catch {
      return null;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}

export async function apiFetch<T = Record<string, unknown>>(
  path: string,
  options: RequestInit & { auth?: boolean } = {}
): Promise<T> {
  const { auth = true, headers, ...rest } = options;
  const url = `${getApiBase()}${path}`;
  const reqHeaders = new Headers(headers);

  if (!reqHeaders.has("Content-Type") && rest.body && typeof rest.body === "string") {
    reqHeaders.set("Content-Type", "application/json");
  }

  if (auth) {
    const { accessToken } = getStoredTokens();
    if (accessToken) {
      reqHeaders.set("Authorization", `Bearer ${accessToken}`);
    }
  }

  let res = await fetch(url, { ...rest, headers: reqHeaders });
  if (res.status === 401 && auth && !path.includes("/auth/refresh")) {
    const renewed = await refreshSessionToken();
    if (renewed) {
      reqHeaders.set("Authorization", `Bearer ${renewed}`);
      res = await fetch(url, { ...rest, headers: reqHeaders });
    }
  }

  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("text/csv")) {
    if (!res.ok) {
      throw new ApiError(`Request failed (${res.status})`, res.status);
    }
    return (await res.text()) as unknown as T;
  }

  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    data = {};
  }

  if (!res.ok || data.success === false) {
    const msg =
      typeof data.error === "string"
        ? data.error
        : typeof data.message === "string"
          ? data.message
          : `Request failed (${res.status})`;
    throw new ApiError(msg, res.status, data);
  }

  return data as T;
}

export async function startOAuthFlow(provider: "anilist" | "mal" | "simkl" | "discord") {
  const redirectUri =
    typeof window !== "undefined" ? `${window.location.origin}/auth/callback/${provider}` : "";
  const data = await apiFetch<{ auth_url: string; state: string }>(
    `/v1/oauth/${provider}/url?redirect_uri=${encodeURIComponent(redirectUri)}`,
    { auth: false }
  );
  if (typeof window !== "undefined") {
    window.sessionStorage.setItem(`commentum_oauth_state_${provider}`, data.state);
    window.location.assign(data.auth_url);
  }
}
