import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7/denonext/supabase-js.mjs'
import { resolveMediaById, isUnknownMediaTitle } from './mediaResolver.ts'

const DANTOTSU_API = 'https://api.dantotsu.app'
const APP_AUTH_KEY = '6*45Qp%W2RS@t38jkXoSKY588Ynj%n'

interface DanAuthResult {
  authToken: string
  userId: string
  username: string
  isMod: boolean
  isAdmin: boolean
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface DanFetchOpts {
  /** Used in log lines, e.g. 'danPostComment' */
  label: string
  /** Per-attempt timeout. Dantotsu can be slow / cold; these run in the background. */
  timeoutMs: number
  /** Extra attempts after the first one (default 2 => 3 attempts total) */
  retries?: number
  /**
   * false for non-idempotent calls (creating a comment). A timeout or 5xx there
   * is ambiguous - Dantotsu may already have created it - so we only retry when
   * we know the request was NOT processed (connection error, 429, 503).
   */
  idempotent?: boolean
  /** Absolute epoch-ms deadline for the whole call (all attempts + waits). */
  deadline?: number
  /**
   * Background/read calls: skip instantly while Dantotsu has us rate-limited,
   * and never sit in a retry loop on 429 (set the cooldown instead).
   */
  respectCooldown?: boolean
}

// Shared across all calls in this isolate: after Dantotsu answers 429 we stop
// hammering it for a while instead of retrying every request into the limit.
let danRateLimitedUntil = 0
export function isDantotsuRateLimited(): boolean {
  return Date.now() < danRateLimitedUntil
}

/**
 * fetch() with a per-attempt timeout, bounded retries and exponential backoff
 * (honours Retry-After). Returns the final Response (check res.ok yourself),
 * or null when every attempt failed at the network level.
 */
async function danFetch(url: string, init: RequestInit, opts: DanFetchOpts): Promise<Response | null> {
  const { label, timeoutMs, retries = 2, idempotent = true, deadline, respectCooldown = false } = opts
  const maxAttempts = retries + 1
  const retryStatus = idempotent
    ? new Set([408, 425, 500, 502, 503, 504, ...(respectCooldown ? [] : [429])])
    : new Set([503, ...(respectCooldown ? [] : [429])])

  if (respectCooldown && isDantotsuRateLimited()) {
    console.log(`[${label}] skipped: Dantotsu rate-limited for another ${Math.ceil((danRateLimitedUntil - Date.now()) / 1000)}s`)
    return null
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const backoff = Math.min(1000 * 2 ** (attempt - 1), 8000) + Math.floor(Math.random() * 250)
    const remaining = deadline ? deadline - Date.now() : Infinity
    if (remaining <= 250) {
      console.warn(`[${label}] time budget exhausted, giving up`)
      return null
    }
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(Math.min(timeoutMs, remaining)) })

      if (res.status === 429) {
        const ra = parseInt(res.headers.get('retry-after') || '', 10)
        const cool = !isNaN(ra) ? Math.min(ra * 1000, 300_000) : 60_000
        danRateLimitedUntil = Math.max(danRateLimitedUntil, Date.now() + cool)
        console.warn(`[${label}] HTTP 429 - Dantotsu cooldown ${Math.round(cool / 1000)}s`)
      }

      if (res.ok || !retryStatus.has(res.status) || attempt === maxAttempts) return res

      const retryAfter = parseInt(res.headers.get('retry-after') || '', 10)
      const wait = !isNaN(retryAfter) ? Math.min(retryAfter * 1000, 10_000) : backoff
      if (deadline && Date.now() + wait >= deadline) return res // no time left to wait + retry
      console.warn(`[${label}] HTTP ${res.status}, retry ${attempt}/${maxAttempts - 1} in ${wait}ms`)
      await res.body?.cancel().catch(() => {})
      await sleep(wait)
    } catch (err) {
      const e = err as any
      const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError'
      if (timedOut && !idempotent) {
        console.error(`[${label}] timed out after ${timeoutMs}ms - NOT retrying (request may have been processed)`)
        return null
      }
      if (attempt === maxAttempts) {
        console.error(`[${label}] failed after ${maxAttempts} attempt(s): ${timedOut ? `timeout ${timeoutMs}ms` : e?.message || e}`)
        return null
      }
      if (deadline && Date.now() + backoff >= deadline) {
        console.warn(`[${label}] ${timedOut ? 'timeout' : e?.message || e} and no time budget left to retry`)
        return null
      }
      console.warn(`[${label}] ${timedOut ? `timeout ${timeoutMs}ms` : e?.message || e}, retry ${attempt}/${maxAttempts - 1} in ${backoff}ms`)
      await sleep(backoff)
    }
  }
  return null
}

// In-memory cache for Dantotsu auth tokens (avoids re-authenticating on every comment action)
const tokenCache = new Map<string, { data: DanAuthResult; expiresAt: number }>()

function getSupabaseClient(supabase?: any) {
  if (supabase) return supabase
  const url = Deno.env.get('SUPABASE_URL')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (url && key) {
    try {
      return createClient(url, key) as any
    } catch (_) {}
  }
  return null
}

/**
 * Exchange an AniList OAuth access token for a Dantotsu AuthToken.
 * Automatically stores & updates the token in `dantotsu_mod_tokens` so it can
 * be reused for staff actions (e.g. Discord bot buttons, AnymeX mod deletes).
 */
export async function danAuthenticate(
  anilistToken: string,
  supabase?: any
): Promise<DanAuthResult | null> {
  if (!anilistToken) return null

  const cached = tokenCache.get(anilistToken)
  if (cached && Date.now() < cached.expiresAt) {
    return cached.data
  }

  try {
    const res = await danFetch(`${DANTOTSU_API}/authenticate`, {
      method: 'POST',
      headers: {
        'appauth': APP_AUTH_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: anilistToken }),
    }, { label: 'danAuth', timeoutMs: 15_000 })

    if (!res) {
      console.warn('[danAuth] Dantotsu /authenticate unreachable (network/timeout)')
      return null
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      console.warn(`[danAuth] Dantotsu auth rejected HTTP ${res.status}${res.status === 400 || res.status === 401 || res.status === 403 ? ' (AniList token invalid/expired?)' : ''}: ${errText.slice(0, 200)}`)
      return null
    }

    const data = await res.json()
    if (!data?.authToken || !data?.user) {
      console.warn('[danAuth] Dantotsu auth returned invalid body')
      return null
    }

    // Dantotsu /authenticate does NOT return is_mod/is_admin.
    // Fetch /user with Authorization header to accurately check mod & admin permissions.
    let rawMod = data.user.is_mod
    let rawAdmin = data.user.is_admin

    try {
      const userRes = await danFetch(`${DANTOTSU_API}/user`, {
        headers: {
          'appauth': APP_AUTH_KEY,
          'Authorization': data.authToken,
        },
      }, { label: 'danAuth:/user', timeoutMs: 10_000 })
      if (userRes?.ok) {
        const userData = await userRes.json()
        if (userData?.user) {
          rawMod = userData.user.is_mod ?? rawMod
          rawAdmin = userData.user.is_admin ?? rawAdmin
        }
      }
    } catch (e) {
      console.warn('[danAuth] Failed to fetch /user permissions:', e)
    }

    const isMod = rawMod === true || rawMod === 1 || rawMod === '1' || rawAdmin === true || rawAdmin === 1 || rawAdmin === '1'
    const isAdmin = rawAdmin === true || rawAdmin === 1 || rawAdmin === '1' || rawMod === true || rawMod === 1 || rawMod === '1'

    const result: DanAuthResult = {
      authToken: data.authToken,
      userId: String(data.user.user_id || data.user.id),
      username: data.user.username || '',
      isMod: isMod,
      isAdmin: isAdmin,
    }

    // Cache for 12 hours (Dantotsu tokens typically last 6 days)
    tokenCache.set(anilistToken, {
      data: result,
      expiresAt: Date.now() + 12 * 60 * 60 * 1000,
    })

    // Store & update token in DB (awaited properly for Deno runtime)
    const db = getSupabaseClient(supabase)
    if (db) {
      try {
        const { error: upsertErr } = await db
          .from('dantotsu_mod_tokens')
          .upsert({
            user_id: result.userId,
            username: result.username,
            anilist_token: anilistToken,
            dantotsu_auth_token: result.authToken,
            is_mod: result.isMod,
            is_admin: result.isAdmin,
            last_verified_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }, { onConflict: 'user_id' })

        if (upsertErr) {
          console.error('[danAuth] Error upserting Dantotsu token to DB:', upsertErr)
        } else {
          console.log(`[danAuth] Stored Dantotsu token for user: ${result.username} (${result.userId}, mod: ${result.isMod}, admin: ${result.isAdmin})`)
        }
      } catch (err) {
        console.error('[danAuth] Exception saving token to DB:', err)
      }
    }

    return result
  } catch (err) {
    console.error('[danAuth] Exception authenticating with Dantotsu:', err)
    return null
  }
}

/**
 * Get Dantotsu moderator credentials for executing staff actions.
 * 1. Checks `dantotsu_mod_tokens` table for the most recent active Dantotsu mod.
 * 2. Uses their stored token (or auto-refreshes using their stored AniList token).
 * 3. Falls back to environment variable DANTOTSU_MOD_AL_TOKEN / DANTOTSU_AL_TOKEN.
 */
export async function getDanModAuth(supabase?: any): Promise<DanAuthResult | null> {
  const db = getSupabaseClient(supabase)
  // 1. Try to load an active moderator token from the database
  if (db) {
    try {
      const { data: storedMod } = await db
        .from('dantotsu_mod_tokens')
        .select('*')
        .order('is_mod', { ascending: false })
        .order('is_admin', { ascending: false })
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      if (storedMod?.anilist_token) {
        // Re-authenticate using the stored AniList token to ensure it's fresh
        const freshAuth = await danAuthenticate(storedMod.anilist_token, db)
        if (freshAuth) {
          return freshAuth
        }
        // If re-auth failed, return cached dantotsu_auth_token as fallback
        if (storedMod.dantotsu_auth_token) {
          return {
            authToken: storedMod.dantotsu_auth_token,
            userId: storedMod.user_id,
            username: storedMod.username,
            isMod: storedMod.is_mod,
            isAdmin: storedMod.is_admin,
          }
        }
      }
    } catch (err) {
      console.warn('[getDanModAuth] Error querying dantotsu_mod_tokens table:', err)
    }
  }

  // 2. Fallback to configured environment token
  const modToken = Deno.env.get('DANTOTSU_MOD_AL_TOKEN') || Deno.env.get('DANTOTSU_AL_TOKEN')
  if (!modToken) {
    console.warn('[danAuth] No moderator token available in DB or environment')
    return null
  }
  return await danAuthenticate(modToken, supabase)
}

/**
 * Convert whatever tag a client sent into the plain number Dantotsu expects
 * (episode or chapter number only). Handles 5, "5", "episode:5", "Episode 5",
 * "Chapter 12", "Ep. 3", "ch-7" ... Non-numbered tags ("Spoiler", "General")
 * return null. Dantotsu tags are integers, so "10.5" -> 10.
 */
export function toDantotsuTag(tag: unknown): number | null {
  if (typeof tag === 'number') {
    return Number.isFinite(tag) && tag >= 0 ? Math.floor(tag) : null
  }
  if (Array.isArray(tag)) {
    for (const t of tag) {
      const n = toDantotsuTag(t)
      if (n != null) return n
    }
    return null
  }
  if (typeof tag !== 'string') return null

  const s = tag.trim()
  if (!s) return null
  // Bare number: "5", "05", "5.5"
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.floor(parseFloat(s))
  // Labelled: "episode:5", "Episode 5", "Chapter 12", "ep.3", "ch-7"
  const m = s.match(/(?:episode|chapter|ep|chap|ch)\b\D*?(\d+)/i)
  if (m) return parseInt(m[1], 10)
  return null
}

/**
 * Post a new comment to Dantotsu API
 */
export async function danPostComment(params: {
  authToken: string
  userId: string
  mediaId: number
  content: string
  tag?: number | null
  parentCommentId?: number | null
}): Promise<number | null> {
  const { authToken, userId, mediaId, content, tag, parentCommentId } = params

  try {
    const body = new URLSearchParams()
    body.append('user_id', String(userId))
    body.append('media_id', String(mediaId))
    body.append('content', content)
    if (tag != null && !isNaN(tag)) {
      body.append('tag', String(tag))
    }
    if (parentCommentId != null && parentCommentId > 0) {
      body.append('parent_comment_id', String(parentCommentId))
    }

    const res = await danFetch(`${DANTOTSU_API}/comments`, {
      method: 'POST',
      headers: {
        'appauth': APP_AUTH_KEY,
        'Authorization': authToken,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    }, { label: 'danPostComment', timeoutMs: 20_000, idempotent: false })

    if (!res) return null

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      console.warn(`[danPostComment] Failed HTTP ${res.status}: ${errText}`)
      return null
    }

    const data = await res.json()
    const danId = data?.id || data?.comment_id
    return typeof danId === 'number' ? danId : parseInt(danId, 10) || null
  } catch (err) {
    console.error('[danPostComment] Exception posting to Dantotsu:', err)
    return null
  }
}

/**
 * Edit an existing comment on Dantotsu API
 */
export async function danEditComment(params: {
  authToken: string
  danCommentId: number
  content: string
}): Promise<boolean> {
  const { authToken, danCommentId, content } = params

  try {
    const body = new URLSearchParams()
    body.append('content', content)

    const res = await danFetch(`${DANTOTSU_API}/comments/${danCommentId}`, {
      method: 'PUT',
      headers: {
        'appauth': APP_AUTH_KEY,
        'Authorization': authToken,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    }, { label: 'danEditComment', timeoutMs: 20_000 })

    if (!res) return false

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      console.warn(`[danEditComment] Failed HTTP ${res.status}: ${errText}`)
      return false
    }

    return true
  } catch (err) {
    console.error('[danEditComment] Exception editing on Dantotsu:', err)
    return false
  }
}

/**
 * Delete a comment on Dantotsu API (works for author self-delete or moderator delete)
 */
export async function danDeleteComment(params: {
  authToken: string
  danCommentId: number
}): Promise<boolean> {
  const { authToken, danCommentId } = params

  try {
    const res = await danFetch(`${DANTOTSU_API}/comments/${danCommentId}`, {
      method: 'DELETE',
      headers: {
        'appauth': APP_AUTH_KEY,
        'Authorization': authToken,
      },
    }, { label: 'danDeleteComment', timeoutMs: 20_000 })

    if (!res) return false

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      console.warn(`[danDeleteComment] Failed HTTP ${res.status}: ${errText}`)
      return false
    }

    return true
  } catch (err) {
    console.error('[danDeleteComment] Exception deleting on Dantotsu:', err)
    return false
  }
}

/**
 * Vote on a Dantotsu comment (voteType: 1 for upvote, -1 for downvote, 0 for remove)
 */
export async function danVoteComment(params: {
  authToken: string
  danCommentId: number
  voteType: number
}): Promise<boolean> {
  const { authToken, danCommentId, voteType } = params

  try {
    const res = await danFetch(`${DANTOTSU_API}/comments/vote/${danCommentId}/${voteType}`, {
      method: 'POST',
      headers: {
        'appauth': APP_AUTH_KEY,
        'Authorization': authToken,
      },
    }, { label: 'danVoteComment', timeoutMs: 15_000 })

    return !!res?.ok
  } catch (err) {
    console.error('[danVoteComment] Exception voting on Dantotsu:', err)
    return false
  }
}

/**
 * Report a Dantotsu comment
 */
export async function danReportComment(params: {
  authToken: string
  danCommentId: number
  username: string
  mediaTitle: string
  reporter: string
  reportedId: string
}): Promise<boolean> {
  const { authToken, danCommentId, username, mediaTitle, reporter, reportedId } = params

  try {
    const body = new URLSearchParams()
    body.append('username', username)
    body.append('mediaName', mediaTitle)
    body.append('reporter', reporter)
    body.append('reportedId', reportedId)

    const res = await danFetch(`${DANTOTSU_API}/report/${danCommentId}`, {
      method: 'POST',
      headers: {
        'appauth': APP_AUTH_KEY,
        'Authorization': authToken,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    }, { label: 'danReportComment', timeoutMs: 20_000, idempotent: false })

    return !!res?.ok
  } catch (err) {
    console.error('[danReportComment] Exception reporting on Dantotsu:', err)
    return false
  }
}

/**
 * Fetch comments for a specific media directly from Dantotsu API
 */
export async function danFetchComments(
  mediaId: number,
  page = 1,
  tag?: number,
  sort?: string,
  authToken?: string,
  deadline?: number
): Promise<any | null> {
  try {
    let url = `${DANTOTSU_API}/comments/${mediaId}/${page}`
    const params = new URLSearchParams()
    if (tag != null) params.append('tag', String(tag))
    if (sort) params.append('sort', sort)
    const qs = params.toString()
    if (qs) url += `?${qs}`

    const headers: Record<string, string> = {
      'appauth': APP_AUTH_KEY,
    }
    if (authToken) {
      headers['Authorization'] = authToken
    }

    const res = await danFetch(url, { headers }, { label: 'danFetchComments', timeoutMs: 10_000, retries: 1, deadline, respectCooldown: true })
    if (!res) return null

    if (!res.ok) {
      console.warn(`[danFetchComments] HTTP ${res.status} for media ${mediaId} page ${page}`)
      return null
    }
    return await res.json()
  } catch (err) {
    console.error('[danFetchComments] Exception fetching comments from Dantotsu:', err)
    return null
  }
}

/**
 * Fetch replies for a parent comment from Dantotsu API
 */
export async function danFetchReplies(
  parentCommentId: number,
  page = 1,
  authToken?: string,
  deadline?: number
): Promise<any | null> {
  try {
    const headers: Record<string, string> = {
      'appauth': APP_AUTH_KEY,
    }
    if (authToken) {
      headers['Authorization'] = authToken
    }

    const res = await danFetch(`${DANTOTSU_API}/comments/parent/${parentCommentId}/${page}`, { headers }, { label: 'danFetchReplies', timeoutMs: 10_000, retries: 1, deadline, respectCooldown: true })
    if (!res) return null

    if (!res.ok) {
      console.warn(`[danFetchReplies] HTTP ${res.status} for parent ${parentCommentId}`)
      return null
    }
    return await res.json()
  } catch (err) {
    console.error(`[danFetchReplies] Exception fetching replies for ${parentCommentId}:`, err)
    return null
  }
}

/**
 * Reconcile already-mapped comments against the Dantotsu rows we just
 * fetched: picks up edits, deletions and vote changes that happened on the
 * Dantotsu side after the initial sync. Count-level vote sync only —
 * Dantotsu does not expose who voted, so per-user vote rows stay untouched.
 * Rows already deleted on our side are never resurrected.
 */
async function reconcileMappedComments(
  db: any,
  danRows: any[],
  idMap: Map<number, number>,
  originMap?: Map<number, string>
): Promise<void> {
  const pairs: { danId: number; commentumId: number; dan: any }[] = []
  for (const row of danRows || []) {
    if (!row?.comment_id) continue
    const commentumId = idMap.get(row.comment_id)
    if (commentumId) pairs.push({ danId: row.comment_id, commentumId, dan: row })
  }
  if (pairs.length === 0) return

  const commentumIds = [...new Set(pairs.map(p => p.commentumId))]
  const { data: ourRows, error: fetchErr } = await db
    .from('comments')
    .select('id, content, deleted, edited, edit_count, edit_history, upvotes, downvotes')
    .in('id', commentumIds)
  if (fetchErr) {
    console.warn('[DantotsuSync] Reconcile fetch failed:', fetchErr.message)
    return
  }

  const ourMap = new Map<number, any>()
  for (const row of ourRows || []) ourMap.set(row.id, row)

  const now = new Date().toISOString()
  let updated = 0

  for (const p of pairs) {
    const ours = ourMap.get(p.commentumId)
    if (!ours || ours.deleted) continue

    const update: Record<string, any> = {}

    if (p.dan.deleted) {
      update.deleted = true
      update.deleted_at = now
      update.deleted_by = 'dantotsu-sync'
    } else {
      let danContent = typeof p.dan.content === 'string' ? p.dan.content.trim() : ''
      // Comments born on our side are pushed to Dantotsu wrapped in ||...||
      // when spoiler-tagged — unwrap before diffing so the wrap itself
      // doesn't register as a Dantotsu-side edit.
      if ((originMap?.get(p.danId) === 'hikaru' || originMap?.get(p.danId) === 'anymex') && /^\|\|[\s\S]*\|\|$/.test(danContent)) {
        danContent = danContent.slice(2, -2).trim()
      }
      const ourContent = typeof ours.content === 'string' ? ours.content.trim() : ''
      if (danContent && danContent !== ourContent) {
        const newContent = danContent.length > 10000 ? danContent.slice(0, 10000) : danContent
        let history: any[] = []
        try { history = ours.edit_history ? JSON.parse(ours.edit_history) : [] } catch (_) { history = [] }
        if (!Array.isArray(history)) history = []
        history.push({ oldContent: ours.content, newContent, editedAt: now, editedBy: 'dantotsu-sync' })
        update.content = newContent
        update.edited = true
        update.edited_at = now
        update.edit_count = (ours.edit_count || 0) + 1
        update.edit_history = JSON.stringify(history)
      }

      const danUp = p.dan.upvotes || 0
      const danDown = p.dan.downvotes || 0
      if (danUp !== (ours.upvotes || 0) || danDown !== (ours.downvotes || 0)) {
        update.upvotes = danUp
        update.downvotes = danDown
        update.vote_score = danUp - danDown
      }
    }

    if (Object.keys(update).length === 0) continue

    const { error } = await db.from('comments').update(update).eq('id', p.commentumId)
    if (error) {
      console.warn(`[DantotsuSync] Reconcile update failed for comment ${p.commentumId}:`, error.message)
    } else {
      updated++
    }
  }

  if (updated > 0) {
    console.log(`[DantotsuSync] Reconciled ${updated} mapped comment(s) from Dantotsu side`)
  }
}

// Media sync rate limiter: avoids spamming Dantotsu on every single page load of the same anime
const mediaSyncCooldown = new Map<string, number>()
const MEDIA_SYNC_COOLDOWN_MS = 60_000
const MEDIA_SYNC_BUDGET_MS = 25_000 // total wall time one sync may spend on Dantotsu
const REPLY_FETCH_CONCURRENCY = 4

/**
 * On-demand sync for a media from Dantotsu:
 * 1. Fetches pages starting from requestedPage (or page 1..totalPages) using active auth token.
 * 2. Ingests all unmapped comments across pages, deduplicating against existing DB comments.
 * 3. Ingests replies recursively for comments that have reply_count > 0.
 * 4. Stops early if it encounters a page where all comments are already synced.
 */
export async function syncMediaFromDantotsu(
  supabase: any,
  mediaId: number,
  requestedPage = 1,
  callerAuthToken?: string,
  budgetMs = MEDIA_SYNC_BUDGET_MS
): Promise<void> {
  if (isDantotsuRateLimited()) return // Dantotsu told us to back off
  const cooldownKey = `${mediaId}:${requestedPage}`
  const lastSync = mediaSyncCooldown.get(cooldownKey)
  if (lastSync && Date.now() - lastSync < MEDIA_SYNC_COOLDOWN_MS) {
    return
  }
  mediaSyncCooldown.set(cooldownKey, Date.now())
  if (mediaSyncCooldown.size > 2000) {
    const cutoff = Date.now() - MEDIA_SYNC_COOLDOWN_MS
    for (const [k, t] of mediaSyncCooldown) if (t < cutoff) mediaSyncCooldown.delete(k)
  }
  const deadline = Date.now() + budgetMs

  try {
    // 1. Get an active auth token to access Dantotsu API (requires Authorization header)
    let authToken = callerAuthToken
    if (!authToken && supabase) {
      const auth = await getDanModAuth(supabase)
      authToken = auth?.authToken
    }
    if (!authToken && supabase) {
      try {
        const { data: anyToken } = await supabase
          .from('dantotsu_mod_tokens')
          .select('dantotsu_auth_token')
          .order('updated_at', { ascending: false })
          .limit(1)
          .maybeSingle()
        if (anyToken?.dantotsu_auth_token) {
          authToken = anyToken.dantotsu_auth_token
        }
      } catch (_) {}
    }

    if (!authToken) {
      console.warn('[syncMediaFromDantotsu] No Dantotsu auth token available for sync')
      return
    }

    // Get media title from cache if available; on a cache miss resolve from
    // AniList (and backfill the cache) so ingested comments never persist
    // 'Unknown Media' when the id alone can tell us the title.
    const { data: cachedMedia } = await supabase
      .from('dantotsu_media_cache')
      .select('media_title, media_type, media_year, media_poster')
      .eq('media_id', mediaId)
      .maybeSingle()

    let mediaMeta = cachedMedia && !isUnknownMediaTitle(cachedMedia.media_title) ? cachedMedia : null
    if (!mediaMeta) {
      mediaMeta = await resolveMediaById(supabase, mediaId, cachedMedia?.media_type)
      if (mediaMeta) {
        // Heal rows this media previously ingested with the Unknown placeholder
        supabase
          .from('comments')
          .update({
            media_type: mediaMeta.media_type,
            media_title: mediaMeta.media_title,
            media_year: mediaMeta.media_year,
            media_poster: mediaMeta.media_poster,
          }, { count: 'exact' })
          .eq('media_id', String(mediaId))
          .eq('media_title', 'Unknown Media')
          .then((r: any) => {
            if (r?.count) console.log(`[DantotsuSync] Healed ${r.count} Unknown Media comment(s) for media ${mediaId}`)
          })
      }
    }
    const mediaTitle = mediaMeta?.media_title || cachedMedia?.media_title || 'Unknown Media'
    const mediaType = mediaMeta?.media_type || cachedMedia?.media_type || 'anime'

    // We fetch starting from requestedPage up to totalPages (capped at 3 pages per request for performance)
    let currentPage = requestedPage
    let maxPages = requestedPage

    while (currentPage <= maxPages && currentPage <= requestedPage + 2) {
      if (Date.now() >= deadline) { console.warn(`[syncMediaFromDantotsu] media ${mediaId}: time budget reached, stopping`); break }
      const data = await danFetchComments(mediaId, currentPage, undefined, undefined, authToken, deadline)
      const danComments = data?.comments
      if (!Array.isArray(danComments) || danComments.length === 0) break

      if (data?.totalPages && typeof data.totalPages === 'number') {
        maxPages = data.totalPages
      }

      const danIds = danComments.map((c: any) => c.comment_id).filter(Boolean)
      if (danIds.length === 0) break

      // Find which are already mapped
      const { data: existingMappings } = await supabase
        .from('dantotsu_id_mappings')
        .select('dantotsu_comment_id, commentum_id, origin')
        .in('dantotsu_comment_id', danIds)

      const mappedSet = new Set<number>()
      const idMap = new Map<number, number>()
      const originMap = new Map<number, string>()
      if (existingMappings) {
        for (const m of existingMappings) {
          mappedSet.add(m.dantotsu_comment_id)
          idMap.set(m.dantotsu_comment_id, m.commentum_id)
          originMap.set(m.dantotsu_comment_id, m.origin || 'dantotsu')
        }
      }

      const unmapped = danComments.filter((c: any) => !mappedSet.has(c.comment_id))

      // Pick up Dantotsu-side edits/deletes/votes on comments we already have
      await reconcileMappedComments(supabase, danComments, idMap, originMap)

      // Ingest unmapped top-level comments
      for (const c of unmapped) {
        const isDel = !!c.deleted

        // First check if already in comments table to prevent duplicate insertion
        let existingId: number | null = null
        if (c.timestamp) {
          const { data: existing } = await supabase
            .from('comments')
            .select('id')
            .eq('media_id', String(mediaId))
            .eq('user_id', String(c.user_id))
            .eq('created_at', c.timestamp)
            .limit(1)
            .maybeSingle()
          if (existing?.id) {
            existingId = existing.id
          }
        }

        if (existingId) {
          idMap.set(c.comment_id, existingId)
          await supabase.from('dantotsu_id_mappings').upsert({
            dantotsu_comment_id: c.comment_id,
            commentum_id: existingId,
            media_id: mediaId,
            origin: 'dantotsu',
          }, { onConflict: 'dantotsu_comment_id' })
          continue
        }

        let pid: number | null = null
        if (c.parent_comment_id && c.parent_comment_id !== 0) {
          pid = idMap.get(c.parent_comment_id) || null
          if (!pid) {
            const { data: pMap } = await supabase
              .from('dantotsu_id_mappings')
              .select('commentum_id')
              .eq('dantotsu_comment_id', c.parent_comment_id)
              .maybeSingle()
            if (pMap?.commentum_id) pid = pMap.commentum_id
          }
        }

        const { data: inserted, error } = await supabase
          .from('comments')
          .insert({
            client_type: 'anilist',
            user_id: String(c.user_id),
            media_id: String(mediaId),
            content: isDel ? '[deleted]' : (c.content || ''),
            username: (c.username || 'unknown').slice(0, 50),
            user_avatar: c.profile_picture_url || null,
            user_role: (c.is_admin || c.is_mod) ? 'moderator' : 'user',
            media_type: mediaType,
            media_title: mediaTitle,
            media_year: mediaMeta?.media_year || null,
            media_poster: mediaMeta?.media_poster || null,
            parent_id: pid,
            deleted: isDel,
            deleted_at: isDel ? c.timestamp || null : null,
            upvotes: c.upvotes || 0,
            downvotes: c.downvotes || 0,
            vote_score: (c.upvotes || 0) - (c.downvotes || 0),
            tags: c.tag ? JSON.stringify([`episode:${c.tag}`]) : null,
            created_at: c.timestamp || null,
            updated_at: c.timestamp || null,
          })
          .select('id')
          .single()

        if (!error && inserted?.id) {
          idMap.set(c.comment_id, inserted.id)
          await supabase.from('dantotsu_id_mappings').upsert({
            dantotsu_comment_id: c.comment_id,
            commentum_id: inserted.id,
            media_id: mediaId,
            origin: 'dantotsu',
          }, { onConflict: 'dantotsu_comment_id' })
          console.log(`[DantotsuSync] Ingested Dantotsu comment ${c.comment_id} -> commentum ${inserted.id}`)
        }
      }

      // Check for replies on comments that report reply_count > 0
      // Support nested replies through a processing queue
      const replyQueue: { danParentId: number; comParentId: number }[] = []
      for (const c of danComments) {
        if (c.reply_count && c.reply_count > 0) {
          const parentCommentumId = idMap.get(c.comment_id)
          if (parentCommentumId) {
            replyQueue.push({ danParentId: c.comment_id, comParentId: parentCommentumId })
          }
        }
      }

      while (replyQueue.length > 0) {
        if (Date.now() >= deadline) { console.warn(`[syncMediaFromDantotsu] media ${mediaId}: time budget reached, ${replyQueue.length} reply thread(s) left for next sync`); break }
        // Fetch a few reply threads in parallel (was one-by-one), then ingest in order
        const batch = replyQueue.splice(0, REPLY_FETCH_CONCURRENCY)
        const batchData = await Promise.all(batch.map((b) => danFetchReplies(b.danParentId, 1, authToken, deadline)))
        for (let bi = 0; bi < batch.length; bi++) {
        const item = batch[bi]
        const repliesData = batchData[bi]
        const replies = repliesData?.comments
        if (!Array.isArray(replies) || replies.length === 0) continue

        const replyIds = replies.map((r: any) => r.comment_id).filter(Boolean)
        const { data: existingReplies } = await supabase
          .from('dantotsu_id_mappings')
          .select('dantotsu_comment_id, commentum_id, origin')
          .in('dantotsu_comment_id', replyIds)

        const mappedReplies = new Map<number, number>()
        const originReplies = new Map<number, string>()
        if (existingReplies) {
          for (const er of existingReplies) {
            mappedReplies.set(er.dantotsu_comment_id, er.commentum_id)
            idMap.set(er.dantotsu_comment_id, er.commentum_id)
            originReplies.set(er.dantotsu_comment_id, er.origin || 'dantotsu')
          }
        }

        // Same reconcile for replies we already have
        await reconcileMappedComments(supabase, replies, mappedReplies, originReplies)

        for (const r of replies) {
          let replyComId = mappedReplies.get(r.comment_id)

          if (!replyComId && r.timestamp) {
            // Check if already in comments table by timestamp/user/media to prevent duplicate
            const { data: existingRep } = await supabase
              .from('comments')
              .select('id')
              .eq('media_id', String(mediaId))
              .eq('user_id', String(r.user_id))
              .eq('created_at', r.timestamp)
              .limit(1)
              .maybeSingle()
            if (existingRep?.id) {
              replyComId = existingRep.id
            }
          }

          if (!replyComId) {
            const isReplyDel = !!r.deleted
            const { data: insertedReply } = await supabase
              .from('comments')
              .insert({
                client_type: 'anilist',
                user_id: String(r.user_id),
                media_id: String(mediaId),
                content: isReplyDel ? '[deleted]' : (r.content || ''),
                username: (r.username || 'unknown').slice(0, 50),
                user_avatar: r.profile_picture_url || null,
                user_role: (r.is_admin || r.is_mod) ? 'moderator' : 'user',
                media_type: mediaType,
                media_title: mediaTitle,
                media_year: mediaMeta?.media_year || null,
                media_poster: mediaMeta?.media_poster || null,
                parent_id: item.comParentId,
                deleted: isReplyDel,
                deleted_at: isReplyDel ? r.timestamp || null : null,
                upvotes: r.upvotes || 0,
                downvotes: r.downvotes || 0,
                vote_score: (r.upvotes || 0) - (r.downvotes || 0),
                tags: r.tag ? JSON.stringify([`episode:${r.tag}`]) : null,
                created_at: r.timestamp || null,
                updated_at: r.timestamp || null,
              })
              .select('id')
              .single()

            if (insertedReply?.id) {
              replyComId = insertedReply.id
            }
          }

          if (replyComId) {
            idMap.set(r.comment_id, replyComId)
            await supabase.from('dantotsu_id_mappings').upsert({
              dantotsu_comment_id: r.comment_id,
              commentum_id: replyComId,
              media_id: mediaId,
              origin: 'dantotsu',
            }, { onConflict: 'dantotsu_comment_id' })
            console.log(`[DantotsuSync] Synced Dantotsu reply ${r.comment_id} -> commentum ${replyComId} (parent ${item.comParentId})`)

            // If this reply itself has replies, queue them too
            if (r.reply_count && r.reply_count > 0) {
              replyQueue.push({ danParentId: r.comment_id, comParentId: replyComId })
            }
          }
        }
        } // end for (batch)
      }

      // If every comment on this page was already mapped and we're scanning page 1,
      // we know older pages are already in DB so we don't need to paginate further!
      if (unmapped.length === 0 && currentPage === 1) {
        break
      }

      currentPage++
    }
  } catch (err) {
    console.error(`[syncMediaFromDantotsu] Error syncing media ${mediaId}:`, err)
  }
}


