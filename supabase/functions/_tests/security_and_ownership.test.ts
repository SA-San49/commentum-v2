import { applyProviderVote, parseUserVotesMap } from '../votes/voteLogic.ts'
import { handleAnnouncementsRequest } from '../announcements/router.ts'
import {
  canModerate,
  canAssignRole,
  getUserRole,
  resolveEffectiveTargetRole,
  isProtectedOwner,
  isProtectedOwnerIdentity,
  isGlobalOwner,
  isSameProviderIdentity,
  normalizeProvider,
  formatProviderIdentity,
  parseProviderIdentity,
  extractAuthToken,
  constantTimeEqual,
  highestRole,
} from '../shared/auth.ts'
import { isUserInRole, getUserRoleFromConfig, forceRefreshCache } from '../shared/configCache.ts'
import { syncCommentumRole } from '../announcements/staffAuth.ts'
import {
  sanitizePublicUserPointsData,
  APPROVED_PUBLIC_USER_POINTS_COLUMNS,
  PRIVATE_USER_POINTS_BREAKDOWN_FIELDS,
  PRIVATE_USER_POINTS_STATS_FIELDS,
  PRIVATE_USER_POINTS_TOP_LEVEL_FIELDS,
} from '../points/privacy.ts'
import { normalizeClientType, isClientTypeSupported, getSupportedClientTypes } from '../shared/clientAuth.ts'
import {
  HIKARU_INITIAL_OWNER,
  HIKARU_ALLOWED_APP_IDS,
  isAllowedAppId,
} from '../shared/hikaruConfig.ts'

// Dual-runtime test registration (works natively in both `deno test` and `bun test`)
const isDeno = typeof (globalThis as any).Deno !== 'undefined'
const registerTest: (name: string, fn: () => void | Promise<void>) => void = isDeno
  ? (name, fn) => (globalThis as any).Deno.test(name, fn)
  : (await import('bun:' + 'test')).test

function assert(cond: unknown, msg = 'Assertion failed'): asserts cond {
  if (!cond) throw new Error(msg)
}

function assertEquals<T>(actual: T, expected: T, msg?: string) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) {
    throw new Error(`${msg ? msg + ': ' : ''}expected ${e}, got ${a}`)
  }
}

async function readRepoFile(relPath: string): Promise<string> {
  const url = new URL(`../../../${relPath}`, import.meta.url)
  if (isDeno) {
    return await (globalThis as any).Deno.readTextFile(url)
  }
  const fsMod = 'node:' + 'fs/promises'
  const fs = await import(fsMod)
  return await fs.readFile(url, 'utf8')
}

async function listRepoDir(relPath: string): Promise<string[]> {
  const url = new URL(`../../../${relPath}`, import.meta.url)
  if (isDeno) {
    const names: string[] = []
    for await (const entry of (globalThis as any).Deno.readDir(url)) {
      names.push(entry.name)
    }
    return names.sort()
  }
  const fsMod = 'node:' + 'fs/promises'
  const fs = await import(fsMod)
  const names = await fs.readdir(url)
  return names.sort()
}

async function runBash(script: string, env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  if (isDeno) {
    const cmd = new (globalThis as any).Deno.Command('bash', {
      args: ['-c', script],
      env,
      stdout: 'piped',
      stderr: 'piped',
    })
    const out = await cmd.output()
    const dec = new TextDecoder()
    return {
      code: out.code,
      stdout: dec.decode(out.stdout),
      stderr: dec.decode(out.stderr),
    }
  }
  const cpMod = 'node:' + 'child_process'
  const cp = await import(cpMod)
  const res = cp.spawnSync('bash', ['-c', script], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  })
  return {
    code: res.status ?? 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  }
}

// =====================================================================
// Realistic in-memory PostgREST / Supabase fake for end-to-end tests
// =====================================================================
type Row = Record<string, any>

function createMockSupabase(initialTables: Record<string, Row[]> = {}) {
  const tables: Record<string, Row[]> = {
    announcements: [],
    announcement_reads: [],
    announcement_views: [],
    dashboard_users: [],
    dashboard_sessions: [],
    config: [
      { key: 'owner_users', value: JSON.stringify(['anilist:7681631']) },
      { key: 'app_owner_users', value: JSON.stringify([]) },
      { key: 'super_admin_users', value: JSON.stringify([]) },
      { key: 'admin_users', value: JSON.stringify([]) },
      { key: 'moderator_users', value: JSON.stringify([]) },
    ],
    commentum_users: [],
    comments: [],
    ownership_audit_log: [],
  }
  for (const [k, rows] of Object.entries(initialTables)) {
    tables[k] = rows.map((r) => ({ ...r }))
  }

  let seq = 100

  function evalOrExpr(row: Row, expr: string): boolean {
    const clauses = expr.split(',').map((c) => c.trim()).filter(Boolean)
    return clauses.some((clause) => {
      const parts = clause.split('.')
      if (parts.length < 3) return false
      const [col, op, ...rest] = parts
      const val = rest.join('.')
      const cell = row[col]
      if (op === 'is' && val === 'null') return cell === null || cell === undefined
      if (op === 'gt') return cell !== null && cell !== undefined && String(cell) > val
      if (op === 'eq') return String(cell) === val
      return false
    })
  }

  function makeQuery(tableName: string) {
    const state: {
      op: 'select' | 'insert' | 'update' | 'upsert' | 'delete'
      payload: any
      onConflict?: string
      selectCols?: string
      selectOpts?: { count?: string; head?: boolean }
      filters: Array<(r: Row) => boolean>
      orders: Array<{ col: string; ascending: boolean }>
      rangeBounds?: [number, number]
      limitCount?: number
      singleMode?: 'single' | 'maybeSingle'
    } = {
      op: 'select',
      payload: null,
      filters: [],
      orders: [],
    }

    const execute = async () => {
      const rows = (tables[tableName] ||= [])
      const match = (r: Row) => state.filters.every((fn) => fn(r))

      if (state.op === 'insert') {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload]
        const inserted: Row[] = []
        for (const item of items) {
          const next = { id: item.id ?? ++seq, created_at: new Date().toISOString(), ...item }
          rows.push(next)
          inserted.push({ ...next })
        }
        if (state.singleMode === 'single' || state.singleMode === 'maybeSingle') {
          return { data: inserted[0] ?? null, error: null }
        }
        return { data: inserted, error: null }
      }

      if (state.op === 'upsert') {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload]
        const conflictCols = (state.onConflict || 'id').split(',').map((c) => c.trim())
        const out: Row[] = []
        for (const item of items) {
          const existing = rows.find((r) =>
            conflictCols.every((col) => String(r[col]) === String(item[col]))
          )
          if (existing) {
            Object.assign(existing, item)
            out.push({ ...existing })
          } else {
            const next = { id: item.id ?? ++seq, created_at: new Date().toISOString(), ...item }
            rows.push(next)
            out.push({ ...next })
          }
        }
        if (state.singleMode === 'single' || state.singleMode === 'maybeSingle') {
          return { data: out[0] ?? null, error: null }
        }
        return { data: out, error: null }
      }

      if (state.op === 'update') {
        const updated: Row[] = []
        for (const r of rows) {
          if (match(r)) {
            Object.assign(r, state.payload)
            updated.push({ ...r })
          }
        }
        if (state.singleMode === 'single') {
          if (updated.length === 0) return { data: null, error: { code: 'PGRST116', message: 'Not found' } }
          return { data: updated[0], error: null }
        }
        if (state.singleMode === 'maybeSingle') {
          return { data: updated[0] ?? null, error: null }
        }
        return { data: updated, error: null }
      }

      if (state.op === 'delete') {
        const removed: Row[] = []
        for (let i = rows.length - 1; i >= 0; i--) {
          if (match(rows[i])) {
            removed.push(rows[i])
            rows.splice(i, 1)
          }
        }
        return { data: removed, error: null }
      }

      // SELECT
      let result = rows.filter(match).map((r) => {
        const copy = { ...r }
        if (tableName === 'dashboard_sessions' && state.selectCols?.includes('dashboard_users')) {
          const joined = (tables.dashboard_users || []).find((u) => u.id === copy.user_id)
          copy.dashboard_users = joined ? { ...joined } : null
        }
        return copy
      })
      const totalCount = result.length

      if (state.orders.length > 0) {
        result.sort((a, b) => {
          for (const o of state.orders) {
            const av = a[o.col]
            const bv = b[o.col]
            if (av === bv) continue
            const cmp = av < bv ? -1 : 1
            return o.ascending ? cmp : -cmp
          }
          return 0
        })
      }

      if (state.rangeBounds) {
        const [from, to] = state.rangeBounds
        result = result.slice(from, to + 1)
      }
      if (state.limitCount !== undefined) {
        result = result.slice(0, state.limitCount)
      }

      if (state.selectOpts?.head) {
        return { data: null, count: totalCount, error: null }
      }

      if (state.singleMode === 'single') {
        if (result.length === 0) {
          return { data: null, error: { code: 'PGRST116', message: 'Row not found' } }
        }
        return { data: result[0], error: null }
      }
      if (state.singleMode === 'maybeSingle') {
        return { data: result[0] ?? null, error: null }
      }

      return { data: result, count: totalCount, error: null }
    }

    const q: any = {
      select(cols?: string, opts?: { count?: string; head?: boolean }) {
        if (state.op === 'select') {
          state.selectCols = cols
          state.selectOpts = opts
        }
        return q
      },
      insert(payload: any) {
        state.op = 'insert'
        state.payload = payload
        return q
      },
      update(payload: any) {
        state.op = 'update'
        state.payload = payload
        return q
      },
      upsert(payload: any, opts?: { onConflict?: string }) {
        state.op = 'upsert'
        state.payload = payload
        state.onConflict = opts?.onConflict
        return q
      },
      delete() {
        state.op = 'delete'
        return q
      },
      eq(col: string, val: any) {
        state.filters.push((r) => r[col] === val || (typeof val === 'string' && String(r[col]) === val))
        return q
      },
      neq(col: string, val: any) {
        state.filters.push((r) => r[col] !== val)
        return q
      },
      gt(col: string, val: any) {
        state.filters.push((r) => r[col] !== null && r[col] !== undefined && String(r[col]) > String(val))
        return q
      },
      in(col: string, vals: any[]) {
        state.filters.push((r) => vals.includes(r[col]))
        return q
      },
      is(col: string, val: any) {
        state.filters.push((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val))
        return q
      },
      or(expr: string) {
        state.filters.push((r) => evalOrExpr(r, expr))
        return q
      },
      order(col: string, opts?: { ascending?: boolean }) {
        state.orders.push({ col, ascending: opts?.ascending !== false })
        return q
      },
      range(from: number, to: number) {
        state.rangeBounds = [from, to]
        return q
      },
      limit(n: number) {
        state.limitCount = n
        return q
      },
      single() {
        state.singleMode = 'single'
        return execute()
      },
      maybeSingle() {
        state.singleMode = 'maybeSingle'
        return execute()
      },
      then(onFulfilled: any, onRejected: any) {
        return execute().then(onFulfilled, onRejected)
      },
    }
    return q
  }

  return {
    tables,
    from(tableName: string) {
      return makeQuery(tableName)
    },
    rpc: async (_fn: string, _args: any) => ({ data: null, error: null }),
  }
}

const TEST_TOKENS: Record<string, { provider: 'anilist' | 'mal' | 'simkl'; provider_user_id: string; username: string; avatar_url?: string }> = {
  'anilist:owner-token': { provider: 'anilist', provider_user_id: '7681631', username: 'San121w', avatar_url: undefined },
  'mal:mal-owner-collision-token': { provider: 'mal', provider_user_id: '7681631', username: 'MalSameNumericId', avatar_url: undefined },
  'simkl:simkl-owner-collision-token': { provider: 'simkl', provider_user_id: '7681631', username: 'SimklSameNumericId', avatar_url: undefined },
  'mal:mal-mod-token': { provider: 'mal', provider_user_id: '55555', username: 'MalAdmin55555', avatar_url: undefined },
  'anilist:anilist-55555-token': { provider: 'anilist', provider_user_id: '55555', username: 'AnilistUser55555', avatar_url: undefined },
  'anilist:user1-token': { provider: 'anilist', provider_user_id: '11111', username: 'AliceAnime', avatar_url: undefined },
  'anilist:user2-token': { provider: 'anilist', provider_user_id: '22222', username: 'BobManga', avatar_url: undefined },
  'anilist:superadmin-token': { provider: 'anilist', provider_user_id: '33333', username: 'SuperMod', avatar_url: undefined },
}

const mockVerifyToken = async (clientType: string, token: string) => {
  const key = `${normalizeClientType(clientType)}:${token}`
  return TEST_TOKENS[key] || null
}

// Synthetic test-only placeholder secrets (never real credentials)
const TEST_ENV: Record<string, string> = {
  DASHBOARD_SETUP_SECRET: 'test-placeholder-setup-key-only',
  OWNER_RECOVERY_SECRET: 'test-placeholder-recovery-key-only',
  ADMIN_SECRET: 'test-placeholder-admin-key-only',
  SUPABASE_SERVICE_ROLE_KEY: 'test-placeholder-service-role-key-only',
}

function makeDeps(supabase: any, envOverride?: Record<string, string | undefined>) {
  const envMap: Record<string, string | undefined> = envOverride ?? TEST_ENV
  return {
    supabase,
    verifyClientToken: mockVerifyToken,
    getEnv: (k: string) => envMap[k],
    sendDiscord: async () => {},
    broadcastFcm: async () => ({}),
  }
}

const BASE = 'https://zlozrvndksllbijznuho.supabase.co/functions/v1/announcements'

function sampleAnnouncements() {
  const future = new Date(Date.now() + 86400_000).toISOString()
  const past = new Date(Date.now() - 86400_000).toISOString()
  return [
    {
      id: 1,
      app_id: 'hikaru',
      title: 'Hikaru Launch',
      short_description: 'Welcome',
      full_content: 'Full launch post',
      status: 'published',
      is_pinned: true,
      priority: 10,
      published_at: new Date(Date.now() - 3600_000).toISOString(),
      expires_at: future,
      view_count: 5,
      read_count: 1,
    },
    {
      id: 2,
      app_id: 'hikaru',
      title: 'Hikaru Draft',
      short_description: 'Secret draft',
      full_content: 'Internal only',
      status: 'draft',
      is_pinned: false,
      priority: 1,
      published_at: null,
      expires_at: null,
      view_count: 0,
      read_count: 0,
    },
    {
      id: 3,
      app_id: 'hikaru',
      title: 'Hikaru Expired',
      short_description: 'Old event',
      full_content: 'Expired content',
      status: 'published',
      is_pinned: false,
      priority: 1,
      published_at: past,
      expires_at: past,
      view_count: 10,
      read_count: 4,
    },
    {
      id: 4,
      app_id: 'anymex',
      title: 'AnymeX Only',
      short_description: 'Other app',
      full_content: 'Isolated to anymex',
      status: 'published',
      is_pinned: false,
      priority: 5,
      published_at: new Date(Date.now() - 1800_000).toISOString(),
      expires_at: future,
      view_count: 2,
      read_count: 1,
    },
  ]
}

// =====================================================================
// 1. ANNOUNCEMENTS ENDPOINT SECURITY TESTS
// =====================================================================

registerTest('announcements: anonymous list works without leaking personalized read status', async () => {
  const sb = createMockSupabase({
    announcements: sampleAnnouncements(),
    announcement_reads: [{ announcement_id: 1, user_id: '11111', app_id: 'hikaru' }],
  })
  const res = await handleAnnouncementsRequest(new Request(`${BASE}?app_id=hikaru`), makeDeps(sb))
  assertEquals(res.status, 200)
  const json = await res.json()
  assertEquals(json.announcements.length, 1)
  assertEquals(json.announcements[0].id, 1)
  assertEquals(json.announcements[0].is_read, undefined)
  assertEquals(json.unread_count, 0)
})

registerTest('announcements: list with unauthenticated user_id returns 401 and mismatch returns 403', async () => {
  const sb = createMockSupabase({
    announcements: sampleAnnouncements(),
    announcement_reads: [{ announcement_id: 1, user_id: '11111', app_id: 'hikaru' }],
  })
  const deps = makeDeps(sb)

  const unauth = await handleAnnouncementsRequest(
    new Request(`${BASE}?app_id=hikaru&user_id=11111&client_type=anilist`),
    deps
  )
  assertEquals(unauth.status, 401)

  const mismatch = await handleAnnouncementsRequest(
    new Request(`${BASE}?app_id=hikaru&user_id=11111&client_type=anilist`, {
      headers: { Authorization: 'Bearer user2-token' },
    }),
    deps
  )
  assertEquals(mismatch.status, 403)

  const valid = await handleAnnouncementsRequest(
    new Request(`${BASE}?app_id=hikaru&user_id=11111&client_type=anilist&include_read=true`, {
      headers: { Authorization: 'Bearer user1-token' },
    }),
    deps
  )
  assertEquals(valid.status, 200)
  const body = await valid.json()
  assertEquals(body.announcements[0].is_read, true)
  assertEquals(body.unread_count, 0)
})

registerTest('announcements: list rejects invalid app_id and non-published status for public callers', async () => {
  const sb = createMockSupabase({ announcements: sampleAnnouncements() })
  const deps = makeDeps(sb)

  const badApp = await handleAnnouncementsRequest(new Request(`${BASE}?app_id=evilapp`), deps)
  assertEquals(badApp.status, 400)

  const draftReq = await handleAnnouncementsRequest(new Request(`${BASE}?app_id=hikaru&status=draft`), deps)
  assertEquals(draftReq.status, 401)
})

registerTest('announcements: get enforces app_id isolation, OAuth for read status, and staff-only drafts/expired', async () => {
  const sb = createMockSupabase({
    announcements: sampleAnnouncements(),
    announcement_reads: [{ announcement_id: 1, user_id: '11111', app_id: 'hikaru' }],
  })
  const deps = makeDeps(sb)

  // Cross-app isolation: announcement #4 belongs to anymex, must NOT be returned for hikaru
  const crossApp = await handleAnnouncementsRequest(new Request(`${BASE}/4?app_id=hikaru`), deps)
  assertEquals(crossApp.status, 404)

  // Invalid app_id
  const badApp = await handleAnnouncementsRequest(new Request(`${BASE}/1?app_id=unknown`), deps)
  assertEquals(badApp.status, 400)

  // Unauthenticated personalized read status blocked
  const unauthRead = await handleAnnouncementsRequest(
    new Request(`${BASE}/1?app_id=hikaru&user_id=11111&client_type=anilist`),
    deps
  )
  assertEquals(unauthRead.status, 401)

  // Mismatched user_id blocked
  const mismatch = await handleAnnouncementsRequest(
    new Request(`${BASE}/1?app_id=hikaru&user_id=11111&client_type=anilist`, {
      headers: { Authorization: 'Bearer user2-token' },
    }),
    deps
  )
  assertEquals(mismatch.status, 403)

  // Verified user gets personalized is_read
  const valid = await handleAnnouncementsRequest(
    new Request(`${BASE}/1?app_id=hikaru&user_id=11111&client_type=anilist`, {
      headers: { Authorization: 'Bearer user1-token' },
    }),
    deps
  )
  assertEquals(valid.status, 200)
  const validJson = await valid.json()
  assertEquals(validJson.announcement.is_read, true)

  // Draft (#2) and expired (#3) hidden from public
  assertEquals((await handleAnnouncementsRequest(new Request(`${BASE}/2?app_id=hikaru`), deps)).status, 404)
  assertEquals((await handleAnnouncementsRequest(new Request(`${BASE}/3?app_id=hikaru`), deps)).status, 404)

  // Staff with admin secret CAN view draft (#2)
  const staffDraft = await handleAnnouncementsRequest(
    new Request(`${BASE}/2?app_id=hikaru`, {
      headers: { 'x-admin-key': TEST_ENV.ADMIN_SECRET },
    }),
    deps
  )
  assertEquals(staffDraft.status, 200)
})

registerTest('announcements: unread-count requires OAuth, enforces user match, and isolates app_id', async () => {
  const sb = createMockSupabase({
    announcements: sampleAnnouncements(),
    announcement_reads: [{ announcement_id: 4, user_id: '11111', app_id: 'anymex' }],
  })
  const deps = makeDeps(sb)

  // Unauthenticated
  assertEquals(
    (await handleAnnouncementsRequest(new Request(`${BASE}/unread-count?app_id=hikaru&user_id=11111&client_type=anilist`), deps)).status,
    401
  )

  // Invalid app_id
  assertEquals(
    (await handleAnnouncementsRequest(new Request(`${BASE}/unread-count?app_id=badapp&user_id=11111&client_type=anilist`, {
      headers: { Authorization: 'Bearer user1-token' },
    }), deps)).status,
    400
  )

  // Mismatched user_id
  assertEquals(
    (await handleAnnouncementsRequest(new Request(`${BASE}/unread-count?app_id=hikaru&user_id=11111&client_type=anilist`, {
      headers: { Authorization: 'Bearer user2-token' },
    }), deps)).status,
    403
  )

  // Valid OAuth: user 11111 read anymex #4, has NOT read hikaru #1 (draft #2 & expired #3 excluded) -> unread_count = 1
  const ok = await handleAnnouncementsRequest(
    new Request(`${BASE}/unread-count?app_id=hikaru&user_id=11111&client_type=anilist`, {
      headers: { Authorization: 'Bearer user1-token' },
    }),
    deps
  )
  assertEquals(ok.status, 200)
  const json = await ok.json()
  assertEquals(json.unread_count, 1)
  assertEquals(json.app_id, 'hikaru')
})

registerTest('announcements: markRead and markViewed enforce app_id, published/expiry, and OAuth rules', async () => {
  const sb = createMockSupabase({ announcements: sampleAnnouncements() })
  const deps = makeDeps(sb)

  // markRead unauthenticated -> 401
  const readUnauth = await handleAnnouncementsRequest(
    new Request(`${BASE}/1/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: 'hikaru', client_type: 'anilist', user_id: '11111' }),
    }),
    deps
  )
  assertEquals(readUnauth.status, 401)

  // markRead cross-app (#4 is anymex) -> 404
  const readCross = await handleAnnouncementsRequest(
    new Request(`${BASE}/4/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user1-token' },
      body: JSON.stringify({ app_id: 'hikaru', client_type: 'anilist', user_id: '11111' }),
    }),
    deps
  )
  assertEquals(readCross.status, 404)

  // markRead draft (#2) & expired (#3) -> 404
  for (const id of [2, 3]) {
    const r = await handleAnnouncementsRequest(
      new Request(`${BASE}/${id}/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user1-token' },
        body: JSON.stringify({ app_id: 'hikaru', client_type: 'anilist', user_id: '11111' }),
      }),
      deps
    )
    assertEquals(r.status, 404, `markRead on announcement ${id} should be 404`)
  }

  // markRead valid -> 200
  const readOk = await handleAnnouncementsRequest(
    new Request(`${BASE}/1/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user1-token' },
      body: JSON.stringify({ app_id: 'hikaru', client_type: 'anilist', user_id: '11111' }),
    }),
    deps
  )
  assertEquals(readOk.status, 200)
  assertEquals(sb.tables.announcement_reads.length, 1)

  // markViewed anonymous (no user_id) -> 200 with user_id = null
  const viewAnon = await handleAnnouncementsRequest(
    new Request(`${BASE}/1/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: 'hikaru' }),
    }),
    deps
  )
  assertEquals(viewAnon.status, 200)
  assertEquals(sb.tables.announcement_views[0].user_id, null)

  // markViewed with user_id & mismatched OAuth -> 403
  const viewSpoof = await handleAnnouncementsRequest(
    new Request(`${BASE}/1/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user2-token' },
      body: JSON.stringify({ app_id: 'hikaru', client_type: 'anilist', user_id: '11111' }),
    }),
    deps
  )
  assertEquals(viewSpoof.status, 403)

  // markViewed cross-app (#4) -> 404 & draft (#2) -> 404
  const viewCross = await handleAnnouncementsRequest(
    new Request(`${BASE}/4/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: 'hikaru' }),
    }),
    deps
  )
  assertEquals(viewCross.status, 404)
})

// =====================================================================
// 2. GLOBAL OWNERSHIP, ROLE HIERARCHY & ESCALATION PREVENTION TESTS
// =====================================================================

registerTest('ownership: role hierarchy separates global owner from app_owner/super_admin and blocks moderation of owner', async () => {
  // Global owner cannot be moderated by ANY role via ordinary moderation
  for (const modRole of ['user', 'moderator', 'admin', 'super_admin', 'app_owner', 'owner']) {
    assertEquals(canModerate(modRole, 'owner'), false, `${modRole} must NOT moderate global owner`)
  }

  // Global owner CAN moderate everyone below owner
  for (const targetRole of ['user', 'moderator', 'admin', 'super_admin', 'app_owner']) {
    assertEquals(canModerate('owner', targetRole), true, `owner must be able to moderate ${targetRole}`)
  }

  // app_owner does NOT have global owner privileges
  assertEquals(isGlobalOwner('app_owner'), false)
  assertEquals(isGlobalOwner('owner'), true)
  assertEquals(canAssignRole('app_owner', 'user', 'owner').allowed, false)
  assertEquals(canAssignRole('app_owner', 'user', 'super_admin').allowed, false)
  assertEquals(canAssignRole('app_owner', 'user', 'app_owner').allowed, false)
  assertEquals(canAssignRole('super_admin', 'user', 'owner').allowed, false)
  assertEquals(canAssignRole('super_admin', 'user', 'super_admin').allowed, false)
  assertEquals(canAssignRole('admin', 'user', 'admin').allowed, false)
  assertEquals(canAssignRole('moderator', 'user', 'moderator').allowed, false)

  // Only global owner can assign super_admin or app_owner
  assertEquals(canAssignRole('owner', 'user', 'super_admin').allowed, true)
  assertEquals(canAssignRole('owner', 'user', 'app_owner').allowed, true)
  assertEquals(canAssignRole('owner', 'admin', 'user').allowed, true)

  // Nobody can promote via ordinary role assignment directly to global owner
  assertEquals(canAssignRole('owner', 'super_admin', 'owner').allowed, false)

  // Protected initial owner is strictly bound to anilist:7681631 (never bare numeric ID or other providers)
  assertEquals(isProtectedOwner('anilist', '7681631'), true)
  assertEquals(isProtectedOwner('mal', '7681631'), false)
  assertEquals(isProtectedOwner('myanimelist', '7681631'), false)
  assertEquals(isProtectedOwner('simkl', '7681631'), false)
  assertEquals(isProtectedOwner('anilist', '11111'), false)
  assertEquals(isProtectedOwner('', '7681631'), false)
  const sb = createMockSupabase()
  assertEquals(await resolveEffectiveTargetRole(sb, 'anilist', '7681631', 'user'), 'owner')
  assertEquals(await resolveEffectiveTargetRole(sb, 'mal', '7681631', 'user'), 'user')
  assertEquals(highestRole('app_owner', 'owner'), 'owner')
  assertEquals(await getUserRole(sb, 'anilist', '7681631'), 'owner')
  assertEquals(await getUserRole(sb, 'mal', '7681631'), 'user')
})

registerTest('ownership: initial owner setup, staff management, escalation blocking, session revocation, & last-owner guard', async () => {
  const sb = createMockSupabase({ announcements: sampleAnnouncements() })
  const deps = makeDeps(sb)

  // 1. Setup rejects short password (<8 chars)
  const shortPw = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-setup-key': TEST_ENV.DASHBOARD_SETUP_SECRET,
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({ client_type: 'anilist', password: 'short' }),
    }),
    deps
  )
  assertEquals(shortPw.status, 400)

  // 2. Setup derives initial global owner strictly from verified OAuth (anilist:7681631 / San121w)
  const setupRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-setup-key': TEST_ENV.DASHBOARD_SETUP_SECRET,
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({ client_type: 'anilist', password: 'OwnerPassword#2026' }),
    }),
    deps
  )
  assertEquals(setupRes.status, 201)
  const setupJson = await setupRes.json()
  assertEquals(setupJson.user.username, HIKARU_INITIAL_OWNER.username)
  assertEquals(setupJson.user.display_name, HIKARU_INITIAL_OWNER.displayName)
  assertEquals(setupJson.user.role, 'owner')
  assertEquals(setupJson.user.linked_client_type, 'anilist')
  assertEquals(setupJson.user.linked_user_id, '7681631')
  assertEquals(setupJson.user.linked_username, 'San121w')
  assert(setupJson.user.linked_username !== 'Hikaru', 'display_name must never replace verified provider username')
  const ownerToken = setupJson.token
  const ownerId = setupJson.user.id

  // 3. Owner creates a super_admin and a moderator
  const createSuper = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        username: 'sub_super',
        password: 'SuperPassword#2026',
        role: 'super_admin',
        display_name: 'Sub Super',
        linked_client_type: 'anilist',
        linked_user_id: '33333',
        linked_username: 'SuperMod',
      }),
    }),
    deps
  )
  assertEquals(createSuper.status, 201)
  const superAdminId = (await createSuper.json()).staff.id

  const createMod = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        username: 'junior_mod',
        password: 'ModPassword#2026',
        role: 'moderator',
        display_name: 'Junior Mod',
        linked_client_type: 'anilist',
        linked_user_id: '22222',
        linked_username: 'BobManga',
      }),
    }),
    deps
  )
  assertEquals(createMod.status, 201)
  const modId = (await createMod.json()).staff.id

  // Login as super_admin and moderator
  const superLogin = await (await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'sub_super', password: 'SuperPassword#2026' }),
    }),
    deps
  )).json()
  const superToken = superLogin.token

  const modLogin = await (await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'junior_mod', password: 'ModPassword#2026' }),
    }),
    deps
  )).json()
  const modToken = modLogin.token

  // 4. Moderator CANNOT archive announcements or manage staff
  const modArchive = await handleAnnouncementsRequest(
    new Request(`${BASE}/1/archive`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${modToken}` },
    }),
    deps
  )
  assertEquals(modArchive.status, 403)

  // 5. super_admin CANNOT create an owner, CANNOT promote self/others to owner, CANNOT modify/delete global owner
  const superCreateOwner = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
      body: JSON.stringify({ username: 'rogue_owner', password: 'RoguePassword#2026', role: 'owner' }),
    }),
    deps
  )
  assertEquals(superCreateOwner.status, 403)

  const superEscalateMod = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff/${modId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
      body: JSON.stringify({ role: 'owner' }),
    }),
    deps
  )
  assertEquals(superEscalateMod.status, 403)

  const superAttackOwner = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff/${ownerId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
      body: JSON.stringify({ is_active: false }),
    }),
    deps
  )
  assertEquals(superAttackOwner.status, 403)

  const superDeleteOwner = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff/${ownerId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${superToken}` },
    }),
    deps
  )
  assertEquals(superDeleteOwner.status, 403)

  // 6. Even the global owner CANNOT demote, deactivate, or delete the LAST active global owner
  const demoteLastOwner = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff/${ownerId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ role: 'admin' }),
    }),
    deps
  )
  assertEquals(demoteLastOwner.status, 400)

  const deactivateLastOwner = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff/${ownerId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ is_active: false }),
    }),
    deps
  )
  assertEquals(deactivateLastOwner.status, 400)

  const deleteLastOwner = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff/${ownerId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerToken}` },
    }),
    deps
  )
  assertEquals(deleteLastOwner.status, 400)

  // 7. Deactivating sub_super IMMEDIATELY revokes their active session
  const deactivateSuper = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff/${superAdminId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ is_active: false }),
    }),
    deps
  )
  assertEquals(deactivateSuper.status, 200)

  const superAfterDeactivate = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/me`, {
      headers: { Authorization: `Bearer ${superToken}` },
    }),
    deps
  )
  assertEquals(superAfterDeactivate.status, 401)

  // 8. Audit log recorded privileged actions
  assert(sb.tables.ownership_audit_log.length >= 3, 'Expected ownership_audit_log entries')
})

// =====================================================================
// 3. OWNER RECOVERY SECURITY TESTS
// =====================================================================

registerTest('owner-recovery: enforces two-factor proof (secret + verified owner OAuth), blocks non-owners, and revokes old sessions', async () => {
  const sb = createMockSupabase()
  const deps = makeDeps(sb)

  // First bootstrap owner account using dedicated setup secret + verified owner OAuth
  const setupRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-setup-key': TEST_ENV.DASHBOARD_SETUP_SECRET,
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({ client_type: 'anilist', password: 'OldOwnerPassword#1' }),
    }),
    deps
  )
  assertEquals(setupRes.status, 201)
  const oldOwnerToken = (await setupRes.json()).token

  // 1. Unauthenticated recovery attempt -> 401
  const noSecret = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/owner-recovery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_type: 'anilist',
        access_token: 'owner-token',
        new_password: 'RecoveredPassword#2026',
      }),
    }),
    deps
  )
  assertEquals(noSecret.status, 401)

  // 2. Wrong recovery secret -> 401
  const badSecret = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/owner-recovery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-recovery-key': 'wrong-secret' },
      body: JSON.stringify({
        client_type: 'anilist',
        access_token: 'owner-token',
        new_password: 'RecoveredPassword#2026',
      }),
    }),
    deps
  )
  assertEquals(badSecret.status, 401)

  // 3. Valid recovery secret + non-owner OAuth (even super_admin!) -> 403 (NO silent transfer!)
  const nonOwnerOAuth = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/owner-recovery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-recovery-key': TEST_ENV.OWNER_RECOVERY_SECRET },
      body: JSON.stringify({
        client_type: 'anilist',
        access_token: 'superadmin-token',
        new_password: 'HijackPassword#2026',
      }),
    }),
    deps
  )
  assertEquals(nonOwnerOAuth.status, 403)

  // 4. Valid recovery secret + live verified owner OAuth (anilist:7681631 / San121w) -> 200
  const okRecovery = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/owner-recovery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-recovery-key': TEST_ENV.OWNER_RECOVERY_SECRET },
      body: JSON.stringify({
        client_type: 'anilist',
        access_token: 'owner-token',
        new_password: 'RecoveredPassword#2026',
      }),
    }),
    deps
  )
  assertEquals(okRecovery.status, 200)
  const recJson = await okRecovery.json()
  assertEquals(recJson.user.role, 'owner')
  assertEquals(recJson.user.linked_user_id, '7681631')
  assertEquals(recJson.user.linked_username, 'San121w')

  // 5. Old owner session MUST be revoked
  const oldSessionCheck = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/me`, {
      headers: { Authorization: `Bearer ${oldOwnerToken}` },
    }),
    deps
  )
  assertEquals(oldSessionCheck.status, 401)

  // 6. New recovered session works & audit log recorded recovery
  const newSessionCheck = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/me`, {
      headers: { Authorization: `Bearer ${recJson.token}` },
    }),
    deps
  )
  assertEquals(newSessionCheck.status, 200)
  assert(
    sb.tables.ownership_audit_log.some((e: any) => e.event_type === 'owner_recovery_completed'),
    'owner_recovery must be audited in ownership_audit_log'
  )
})

// =====================================================================
// 4. CLIENT COMPATIBILITY, AUTH HELPERS, SQL & WORKFLOW INVARIANTS
// =====================================================================

registerTest('client-compat & helpers: AniList-only normalizeClientType, extractAuthToken, constantTimeEqual, app IDs', () => {
  assertEquals(normalizeClientType('AniList'), 'anilist')
  assertEquals(normalizeClientType('anilist'), 'anilist')
  assertEquals(normalizeClientType('myanimelist'), '')
  assertEquals(normalizeClientType('mal'), '')
  assertEquals(normalizeClientType('SIMKL'), '')
  assertEquals(isClientTypeSupported('anilist'), true)
  assertEquals(isClientTypeSupported('mal'), false)
  assertEquals(isClientTypeSupported('myanimelist'), false)
  assertEquals(isClientTypeSupported('simkl'), false)
  assertEquals(getSupportedClientTypes(), ['anilist'])

  assertEquals(isAllowedAppId('hikaru'), true)
  assertEquals(isAllowedAppId('anymex'), true)
  assertEquals(isAllowedAppId('evilapp'), false)
  assert(HIKARU_ALLOWED_APP_IDS.includes('hikaru'))

  const reqWithBearer = new Request(BASE, { headers: { Authorization: 'Bearer abc-123' } })
  assertEquals(extractAuthToken(reqWithBearer, {}), 'abc-123')
  const reqBodyOnly = new Request(BASE)
  assertEquals(extractAuthToken(reqBodyOnly, { access_token: 'body-tok' }), 'body-tok')

  assertEquals(constantTimeEqual('secret-value', 'secret-value'), true)
  assertEquals(constantTimeEqual('secret-value', 'secret-valuX'), false)
  assertEquals(constantTimeEqual('short', 'much-longer'), false)
})

registerTest('migrations & workflow: zero duplicate prefixes, SQL hardening & deployment safety invariants intact', async () => {
  const migFiles = (await listRepoDir('supabase/migrations')).filter((f) => f.endsWith('.sql'))
  assert(migFiles.length >= 50, `Expected >= 50 SQL migrations, got ${migFiles.length}`)

  const prefixes = migFiles.map((f) => f.split('_')[0])
  const uniquePrefixes = new Set(prefixes)
  assertEquals(uniquePrefixes.size, prefixes.length, 'Duplicate migration prefixes detected')

  const sql350 = await readRepoFile('supabase/migrations/0350_customizations_catalog.sql')
  assert(sql350.includes('DROP POLICY IF EXISTS "Allow public read for active customizations"'))
  assert(sql350.includes('DROP POLICY IF EXISTS "Allow service_role full management on customizations"'))

  const sql053 = await readRepoFile('supabase/migrations/053_hikaru_rls_and_security_hardening.sql')
  const required053 = [
    'DROP POLICY IF EXISTS "System can manage discord notifications" ON public.discord_notifications;',
    'DROP POLICY IF EXISTS "Anyone can read commentum users" ON public.commentum_users;',
    'REVOKE ALL ON FUNCTION public.claim_ad_points(TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;',
    'REVOKE ALL ON FUNCTION public.spend_points_once(TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;',
    'REVOKE ALL ON FUNCTION public.adjust_user_points(TEXT, TEXT, BIGINT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;',
    'REVOKE ALL ON FUNCTION public.add_user_warning(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;',
    'REVOKE ALL ON FUNCTION public.ban_commentum_user(TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER) FROM PUBLIC, anon, authenticated;',
    'REVOKE ALL ON FUNCTION public.mute_commentum_user(TEXT, TEXT, INTEGER, TEXT, TEXT) FROM PUBLIC, anon, authenticated;',
    'REVOKE ALL ON FUNCTION public.unwarn_commentum_user(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;',
    'REVOKE ALL ON FUNCTION public.check_user_restrictions(TEXT, TEXT) FROM PUBLIC, anon, authenticated;',
    'REVOKE ALL ON FUNCTION public.get_user_statistics(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;',
    'CREATE TABLE IF NOT EXISTS public.ownership_audit_log',
    'CREATE TRIGGER trg_protect_last_dashboard_owner',
    'CREATE TRIGGER trg_protect_global_owner_config',
    'CREATE TRIGGER trg_protect_global_owner_user',
    'CREATE POLICY "Public read published announcements"',
    'CREATE POLICY "Public read user_points"',
    'CREATE POLICY "Public read non-sensitive config"',
  ]
  for (const snippet of required053) {
    assert(sql053.includes(snippet), `Missing required SQL hardening statement: ${snippet}`)
  }

  const wf = await readRepoFile('.github/workflows/hikaru-deploy.yml')
  assert(wf.includes('workflow_dispatch:'), 'hikaru-deploy.yml must use workflow_dispatch')
  assert(!/^\s*push\s*:/m.test(wf), 'hikaru-deploy.yml must NOT trigger on push')
  assert(wf.includes('EXPECTED_REF="zlozrvndksllbijznuho"'), 'Target project ref must be locked to zlozrvndksllbijznuho')
  assert(wf.includes('permissions:'), 'hikaru-deploy.yml must declare explicit permissions')
  assert(wf.includes('concurrency:'), 'hikaru-deploy.yml must declare concurrency')
})


// =====================================================================
// 5. REGRESSION TESTS — BLOCKER 1: user_points PRIVACY & SQL GRANTS
// =====================================================================

registerTest('blocker-1 privacy: sanitizePublicUserPointsData strips all private penalty/moderation/spend fields while keeping public fields', () => {
  const fullPayload = {
    points: 1200,
    real_points: 1150,
    points_spent: 250,
    points_bonus: 100,
    adjustments: -50,
    is_infinite: false,
    display_points: '1200',
    tier: 'active',
    streak: 12,
    longest_streak: 25,
    role: 'user',
    role_bonus: 0,
    rank: 7,
    next_tier_at: 1500,
    points_to_next_tier: 300,
    breakdown: {
      from_comments: 800,
      from_upvotes_received: 400,
      from_downvotes_received: -45,
      from_votes_cast: 120,
      from_pinned: 50,
      from_streak_bonus: 30,
      from_role_bonus: 0,
      from_ads: 100,
      penalty_warnings: -40,
      penalty_mod_deletes: -25,
      penalty_ban: -100,
      points_spent: -250,
      adjustments: -50,
    },
    stats: {
      comment_count: 160,
      top_level_comments: 90,
      replies: 70,
      upvotes_from_others: 80,
      downvotes_from_others: 15,
      vote_count: 120,
      pinned_count: 2,
      warnings: 40,
    },
  }

  const sanitized = sanitizePublicUserPointsData(fullPayload)

  // Approved public fields remain intact
  assertEquals(sanitized.points, 1200)
  assertEquals(sanitized.real_points, 1150)
  assertEquals(sanitized.tier, 'active')
  assertEquals(sanitized.streak, 12)
  assertEquals(sanitized.longest_streak, 25)
  assertEquals(sanitized.rank, 7)
  assertEquals(sanitized.breakdown.from_comments, 800)
  assertEquals(sanitized.breakdown.from_upvotes_received, 400)
  assertEquals(sanitized.stats.comment_count, 160)
  assertEquals(sanitized.stats.upvotes_from_others, 80)

  // Every private top-level, breakdown, and stats field MUST be absent
  for (const key of PRIVATE_USER_POINTS_TOP_LEVEL_FIELDS) {
    assert(!(key in sanitized), `Private top-level field leaked: ${key}`)
  }
  for (const key of PRIVATE_USER_POINTS_BREAKDOWN_FIELDS) {
    assert(!(key in sanitized.breakdown), `Private breakdown field leaked: ${key}`)
  }
  for (const key of PRIVATE_USER_POINTS_STATS_FIELDS) {
    assert(!(key in sanitized.stats), `Private stats field leaked: ${key}`)
  }
})

registerTest('blocker-1 SQL grants & views: user_points restricts anon/authenticated to approved columns only and revokes private RPCs/views', async () => {
  const sql053 = await readRepoFile('supabase/migrations/053_hikaru_rls_and_security_hardening.sql')

  // 1. Broad table-level privileges on user_points MUST be revoked BEFORE column-level GRANT SELECT
  const revokeIdx = sql053.indexOf('REVOKE ALL ON public.user_points FROM PUBLIC, anon, authenticated;')
  assert(revokeIdx !== -1, 'Must revoke broad table-level privileges on public.user_points')

  const grantMatch = sql053.match(/GRANT SELECT\s*\(([^)]+)\)\s*ON public\.user_points TO anon, authenticated;/i)
  assert(grantMatch !== null, 'Must grant column-level SELECT on public.user_points to anon, authenticated')
  assert(sql053.indexOf(grantMatch[0]) > revokeIdx, 'Column-level GRANT SELECT must come AFTER REVOKE ALL on user_points')

  const grantedColumns = grantMatch[1]
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean)
  assertEquals(grantedColumns.slice().sort(), [...APPROVED_PUBLIC_USER_POINTS_COLUMNS].sort())

  // Private or non-approved columns must NEVER appear in the public column grant
  for (const forbidden of ['points_spent', 'points_bonus', 'from_downvotes_received', 'penalty_warnings', 'penalty_mod_deletes', 'penalty_ban']) {
    assert(!grantedColumns.includes(forbidden), `Forbidden column granted publicly on user_points: ${forbidden}`)
  }

  // 2. Public view public_user_points uses security_invoker = true and only exposes approved columns
  assert(sql053.includes('CREATE OR REPLACE VIEW public.public_user_points'), 'Missing public_user_points view')
  assert(sql053.includes('WITH (security_invoker = true) AS'), 'public_user_points must use security_invoker = true')

  // 3. Alternate exposure paths (get_user_points, get_user_points_base, get_unified_user_record, commentum_user_summary, is_user_in_role) MUST be revoked from PUBLIC/anon/authenticated
  const requiredRevokes = [
    'REVOKE ALL ON FUNCTION public.get_user_points(TEXT, TEXT) FROM PUBLIC, anon, authenticated;',
    'GRANT EXECUTE ON FUNCTION public.get_user_points(TEXT, TEXT) TO service_role;',
    'REVOKE ALL ON FUNCTION public.get_user_points_base(TEXT, TEXT) FROM PUBLIC, anon, authenticated;',
    'GRANT EXECUTE ON FUNCTION public.get_user_points_base(TEXT, TEXT) TO service_role;',
    'REVOKE ALL ON FUNCTION public.get_unified_user_record(TEXT, TEXT) FROM PUBLIC, anon, authenticated;',
    'GRANT EXECUTE ON FUNCTION public.get_unified_user_record(TEXT, TEXT) TO service_role;',
    'REVOKE ALL ON FUNCTION public.is_user_in_role(TEXT, TEXT) FROM PUBLIC, anon, authenticated;',
    'REVOKE ALL ON public.commentum_user_summary FROM PUBLIC, anon, authenticated;',
    'ALTER VIEW public.commentum_user_summary SET (security_invoker = true);',
  ]
  for (const stmt of requiredRevokes) {
    assert(sql053.includes(stmt), `Missing required privacy revocation: ${stmt}`)
  }

  // 4. Privacy-safe get_public_user_points strips all private fields
  const pubFnStart = sql053.indexOf('CREATE OR REPLACE FUNCTION public.get_public_user_points(')
  assert(pubFnStart !== -1, 'Missing public.get_public_user_points RPC')
  const pubFnBody = sql053.slice(pubFnStart, sql053.indexOf('$$;', pubFnStart) + 3)
  for (const strippedKey of [
    "'from_downvotes_received'",
    "'penalty_warnings'",
    "'penalty_mod_deletes'",
    "'penalty_ban'",
    "'adjustments'",
    "'points_spent'",
    "'points_bonus'",
    "'warnings'",
    "'downvotes_from_others'",
  ]) {
    assert(pubFnBody.includes(strippedKey), `get_public_user_points must strip ${strippedKey}`)
  }
})

// =====================================================================
// 6. REGRESSION TESTS — BLOCKER 2: PROVIDER-AWARE OWNER & ROLE RESOLUTION
// =====================================================================

registerTest('blocker-2 identity: enforces AniList-only provider identity and rejects MAL/SIMKL/bare IDs', async () => {
  const sb = createMockSupabase({
    commentum_users: [
      { commentum_client_type: 'anilist', commentum_user_id: '7681631', commentum_user_role: 'owner' },
      { commentum_client_type: 'mal', commentum_user_id: '7681631', commentum_user_role: 'user' },
      { commentum_client_type: 'simkl', commentum_user_id: '7681631', commentum_user_role: 'user' },
      { commentum_client_type: 'myanimelist', commentum_user_id: '55555', commentum_user_role: 'admin' },
      { commentum_client_type: 'anilist', commentum_user_id: '55555', commentum_user_role: 'user' },
      { commentum_client_type: 'anilist', commentum_user_id: '44444', commentum_user_role: 'moderator' },
    ],
    config: [
      // Even if a legacy bare numeric ID or non-AniList entry existed in config,
      // AniList-only resolution MUST ignore bare IDs and non-AniList entries.
      { key: 'owner_users', value: JSON.stringify(['anilist:7681631', '7681631']) },
      { key: 'app_owner_users', value: JSON.stringify(['simkl:88888', 'anilist:88888']) },
      { key: 'super_admin_users', value: JSON.stringify([]) },
      { key: 'admin_users', value: JSON.stringify(['mal:55555', '55555']) },
      { key: 'moderator_users', value: JSON.stringify(['anilist:44444']) },
    ],
  })
  await forceRefreshCache(sb)

  // Protected owner is strictly anilist:7681631 ONLY
  assertEquals(isProtectedOwner('anilist', '7681631'), true)
  assertEquals(isProtectedOwner('AniList', '7681631'), true)
  assertEquals(isProtectedOwner('mal', '7681631'), false)
  assertEquals(isProtectedOwner('myanimelist', '7681631'), false)
  assertEquals(isProtectedOwner('simkl', '7681631'), false)
  assertEquals(isProtectedOwner('other', '7681631'), false)
  assertEquals(isProtectedOwner(undefined, '7681631'), false)
  assertEquals(isProtectedOwnerIdentity('anilist:7681631'), true)
  assertEquals(isProtectedOwnerIdentity('mal:7681631'), false)
  assertEquals(isProtectedOwnerIdentity('7681631'), false)

  // AniList-only getUserRole fails closed to 'user' for unsupported providers
  assertEquals(await getUserRole(sb, 'anilist', '7681631'), 'owner')
  assertEquals(await getUserRole(sb, 'mal', '7681631'), 'user')
  assertEquals(await getUserRole(sb, 'myanimelist', '7681631'), 'user')
  assertEquals(await getUserRole(sb, 'simkl', '7681631'), 'user')
  assertEquals(await getUserRole(sb, '', '7681631'), 'user')
  assertEquals(await getUserRole(sb, 'evil_provider', '7681631'), 'user')

  // Legacy MAL/Simkl records cannot obtain elevated roles
  assertEquals(await getUserRole(sb, 'mal', '55555'), 'user')
  assertEquals(await getUserRole(sb, 'myanimelist', '55555'), 'user')
  assertEquals(await getUserRole(sb, 'anilist', '55555'), 'user')
  assertEquals(await getUserRole(sb, 'simkl', '55555'), 'user')
  assertEquals(await getUserRole(sb, 'simkl', '88888'), 'user')
  assertEquals(await getUserRole(sb, 'anilist', '88888'), 'app_owner')
  assertEquals(await getUserRole(sb, 'anilist', '44444'), 'moderator')

  // configCache helpers are strictly AniList-only and provider-qualified
  assertEquals(await isUserInRole(sb, 'anilist', '7681631', 'owner_users'), true)
  assertEquals(await isUserInRole(sb, 'mal', '7681631', 'owner_users'), false)
  assertEquals(await getUserRoleFromConfig(sb, 'mal', '55555'), 'user')
  assertEquals(await getUserRoleFromConfig(sb, 'anilist', '55555'), 'user')
  assertEquals(await getUserRoleFromConfig(sb, 'anilist', '44444'), 'moderator')

  // resolveEffectiveTargetRole protects anilist:7681631 even with stale rowRole='user',
  // while non-AniList providers fail closed to 'user'
  assertEquals(await resolveEffectiveTargetRole(sb, 'anilist', '7681631', 'user'), 'owner')
  assertEquals(canModerate('super_admin', await resolveEffectiveTargetRole(sb, 'anilist', '7681631', 'user')), false)
  assertEquals(await resolveEffectiveTargetRole(sb, 'mal', '7681631', 'user'), 'user')
  assertEquals(canModerate('moderator', await resolveEffectiveTargetRole(sb, 'mal', '7681631', 'user')), true)

  // Announcements OAuth admin access rejects mal:7681631 and simkl:7681631 while allowing anilist:7681631
  const deps = makeDeps(sb)
  for (const [provider, tok] of [['mal', 'mal-owner-collision-token'], ['simkl', 'simkl-owner-collision-token']] as const) {
    const res = await handleAnnouncementsRequest(
      new Request(`${BASE}/announcements`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-client-type': provider,
          Authorization: `Bearer ${tok}`,
        },
        body: JSON.stringify({ title: 'Spoofed', short_description: 'Should fail', app_id: 'hikaru' }),
      }),
      deps
    )
    assert(res.status === 401 || res.status === 403, `${provider}:7681631 must NOT inherit anilist:7681631 owner privileges (got ${res.status})`)
    const errBody = await res.json()
    assert(errBody.error === 'Admin or Staff access required' || errBody.error === 'Invalid or expired client token', `Unexpected error for ${provider}: ${errBody.error}`)
  }

  const okOwnerPost = await handleAnnouncementsRequest(
    new Request(`${BASE}/announcements`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-client-type': 'anilist',
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({ title: 'Legit Owner Post', short_description: 'Works', full_content: 'Full content', app_id: 'hikaru' }),
    }),
    deps
  )
  assertEquals(okOwnerPost.status, 201)

  // syncCommentumRole updates ONLY supported AniList provider and writes provider-qualified config entries
  await syncCommentumRole(sb, 'moderator', 'anilist', '99900')
  await syncCommentumRole(sb, 'moderator', 'mal', '99901')
  const modCfgRow = sb.tables.config.find((c: any) => c.key === 'moderator_users')
  const modCfg = JSON.parse(modCfgRow?.value || '[]')
  assert(modCfg.includes('anilist:99900'), 'syncCommentumRole must store provider-qualified anilist:99900')
  assert(!modCfg.includes('mal:99901'), 'syncCommentumRole must ignore unsupported mal provider')
  assert(!modCfg.includes('99900'), 'syncCommentumRole must never store bare numeric ID')

  // Helper sanity checks (AniList-only)
  assertEquals(normalizeProvider('AniList'), 'anilist')
  assertEquals(normalizeProvider('MyAnimeList'), '')
  assertEquals(normalizeProvider('mal'), '')
  assertEquals(normalizeProvider('simkl'), '')
  assertEquals(normalizeProvider('unknown'), '')
  assertEquals(formatProviderIdentity('anilist', '123'), 'anilist:123')
  assertEquals(formatProviderIdentity('mal', '123'), null)
  assertEquals(formatProviderIdentity('simkl', '123'), null)
  assertEquals(formatProviderIdentity('unknown', '123'), null)
  assertEquals(parseProviderIdentity('7681631'), null)
  assertEquals(parseProviderIdentity('mal:7681631'), null)
  assertEquals(parseProviderIdentity('anilist:7681631')?.key, 'anilist:7681631')
  assertEquals(isSameProviderIdentity('anilist', '55', 'AniList', '55'), true)
  assertEquals(isSameProviderIdentity('mal', '55', 'myanimelist', '55'), false)
  assertEquals(isSameProviderIdentity('mal', '55', 'anilist', '55'), false)
})

// =====================================================================
// 7. REGRESSION TESTS — BLOCKER 3: SETUP & RECOVERY HARDENING
// =====================================================================

registerTest('blocker-3 setup: fails closed when DASHBOARD_SETUP_SECRET is unset and rejects ADMIN_SECRET / SERVICE_ROLE / wrong provider / spoofed linked_user_id', async () => {
  // 1. Missing DASHBOARD_SETUP_SECRET -> 503 fail-closed even if ADMIN_SECRET & SERVICE_ROLE_KEY are set and supplied
  const sbUnset = createMockSupabase()
  const depsUnset = makeDeps(sbUnset, {
    ADMIN_SECRET: TEST_ENV.ADMIN_SECRET,
    SUPABASE_SERVICE_ROLE_KEY: TEST_ENV.SUPABASE_SERVICE_ROLE_KEY,
  })
  const unsetRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-setup-key': TEST_ENV.ADMIN_SECRET,
        'x-admin-key': TEST_ENV.ADMIN_SECRET,
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({
        client_type: 'anilist',
        setup_key: TEST_ENV.SUPABASE_SERVICE_ROLE_KEY,
        password: 'ValidPassword#2026',
      }),
    }),
    depsUnset
  )
  assertEquals(unsetRes.status, 503, 'Setup must fail closed when DASHBOARD_SETUP_SECRET is not configured')
  assertEquals(sbUnset.tables.dashboard_users.length, 0)

  const sb = createMockSupabase()
  const deps = makeDeps(sb)

  // 2. ADMIN_SECRET fallback MUST be rejected (401)
  const adminFallback = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-key': TEST_ENV.ADMIN_SECRET,
        'x-setup-key': TEST_ENV.ADMIN_SECRET,
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({ client_type: 'anilist', password: 'ValidPassword#2026' }),
    }),
    deps
  )
  assertEquals(adminFallback.status, 401, 'ADMIN_SECRET must NEVER authorize /auth/setup')

  // 3. SUPABASE_SERVICE_ROLE_KEY fallback MUST be rejected (401)
  const serviceFallback = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-setup-key': TEST_ENV.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({ client_type: 'anilist', password: 'ValidPassword#2026' }),
    }),
    deps
  )
  assertEquals(serviceFallback.status, 401, 'SUPABASE_SERVICE_ROLE_KEY must NEVER authorize /auth/setup')

  // 4. Dedicated setup secret WITHOUT OAuth token MUST be rejected (401)
  const noOAuth = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-setup-key': TEST_ENV.DASHBOARD_SETUP_SECRET,
      },
      body: JSON.stringify({
        linked_client_type: 'anilist',
        linked_user_id: '7681631',
        password: 'ValidPassword#2026',
      }),
    }),
    deps
  )
  assertEquals(noOAuth.status, 401, 'Setup must require live verified OAuth authentication')

  // 5. Dedicated setup secret + wrong provider with same numeric ID (mal:7681631 & simkl:7681631) -> 403
  for (const [provider, tok] of [['mal', 'mal-owner-collision-token'], ['simkl', 'simkl-owner-collision-token']] as const) {
    const wrongProv = await handleAnnouncementsRequest(
      new Request(`${BASE}/auth/setup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-setup-key': TEST_ENV.DASHBOARD_SETUP_SECRET,
          Authorization: `Bearer ${tok}`,
        },
        body: JSON.stringify({ client_type: provider, password: 'ValidPassword#2026' }),
      }),
      deps
    )
    assert(wrongProv.status === 401 || wrongProv.status === 403, `Setup must reject ${provider}:7681631 (got ${wrongProv.status})`)
  }

  // 6. Dedicated setup secret + non-owner AniList user (anilist:11111) -> 403
  const wrongUser = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-setup-key': TEST_ENV.DASHBOARD_SETUP_SECRET,
        Authorization: 'Bearer user1-token',
      },
      body: JSON.stringify({ client_type: 'anilist', password: 'ValidPassword#2026' }),
    }),
    deps
  )
  assertEquals(wrongUser.status, 403, 'Setup must reject non-owner AniList user')

  // 7. Dedicated setup secret + verified owner OAuth + spoofed client linked_user_id -> 403
  const spoofLinked = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-setup-key': TEST_ENV.DASHBOARD_SETUP_SECRET,
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({
        client_type: 'anilist',
        linked_user_id: '99999',
        password: 'ValidPassword#2026',
      }),
    }),
    deps
  )
  assertEquals(spoofLinked.status, 403, 'Setup must reject client-supplied linked_user_id mismatching OAuth identity')

  // 8. Legitimate setup with dedicated DASHBOARD_SETUP_SECRET + verified anilist:7681631 OAuth -> 201
  const okSetup = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-setup-key': TEST_ENV.DASHBOARD_SETUP_SECRET,
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({ client_type: 'anilist', password: 'ValidPassword#2026' }),
    }),
    deps
  )
  assertEquals(okSetup.status, 201)
  const okJson = await okSetup.json()
  assertEquals(okJson.user.linked_client_type, 'anilist')
  assertEquals(okJson.user.linked_user_id, '7681631')
  assertEquals(okJson.user.linked_username, 'San121w')
})

registerTest('blocker-3 recovery: fails closed when OWNER_RECOVERY_SECRET is unset and rejects ADMIN_SECRET / SERVICE_ROLE / wrong provider / spoofed linked_user_id', async () => {
  const sb = createMockSupabase()
  const deps = makeDeps(sb)

  // Bootstrap legitimate owner first
  const setupRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-setup-key': TEST_ENV.DASHBOARD_SETUP_SECRET,
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({ client_type: 'anilist', password: 'InitialOwnerPassword#1' }),
    }),
    deps
  )
  assertEquals(setupRes.status, 201)

  // 1. Missing OWNER_RECOVERY_SECRET -> 503 fail-closed even when ADMIN_SECRET & SERVICE_ROLE_KEY are set
  const depsNoRecoverySecret = makeDeps(sb, {
    DASHBOARD_SETUP_SECRET: TEST_ENV.DASHBOARD_SETUP_SECRET,
    ADMIN_SECRET: TEST_ENV.ADMIN_SECRET,
    SUPABASE_SERVICE_ROLE_KEY: TEST_ENV.SUPABASE_SERVICE_ROLE_KEY,
  })
  const unsetRec = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/owner-recovery`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-recovery-key': TEST_ENV.ADMIN_SECRET,
        'x-admin-key': TEST_ENV.ADMIN_SECRET,
      },
      body: JSON.stringify({
        client_type: 'anilist',
        access_token: 'owner-token',
        new_password: 'NewPassword#2026',
      }),
    }),
    depsNoRecoverySecret
  )
  assertEquals(unsetRec.status, 503, 'Owner recovery must fail closed when OWNER_RECOVERY_SECRET is unset')

  // 2. ADMIN_SECRET fallback MUST be rejected (401)
  const adminRec = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/owner-recovery`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-key': TEST_ENV.ADMIN_SECRET,
        'x-recovery-key': TEST_ENV.ADMIN_SECRET,
      },
      body: JSON.stringify({
        client_type: 'anilist',
        access_token: 'owner-token',
        new_password: 'NewPassword#2026',
      }),
    }),
    deps
  )
  assertEquals(adminRec.status, 401, 'ADMIN_SECRET must NEVER authorize owner recovery')

  // 3. SUPABASE_SERVICE_ROLE_KEY fallback MUST be rejected (401)
  const svcRec = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/owner-recovery`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-recovery-key': TEST_ENV.SUPABASE_SERVICE_ROLE_KEY,
      },
      body: JSON.stringify({
        client_type: 'anilist',
        access_token: 'owner-token',
        new_password: 'NewPassword#2026',
      }),
    }),
    deps
  )
  assertEquals(svcRec.status, 401, 'SUPABASE_SERVICE_ROLE_KEY must NEVER authorize owner recovery')

  // 4. Dedicated OWNER_RECOVERY_SECRET + mal:7681631 / simkl:7681631 -> 403
  for (const [provider, tok] of [['mal', 'mal-owner-collision-token'], ['simkl', 'simkl-owner-collision-token']] as const) {
    const wrongProvRec = await handleAnnouncementsRequest(
      new Request(`${BASE}/auth/owner-recovery`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-recovery-key': TEST_ENV.OWNER_RECOVERY_SECRET,
        },
        body: JSON.stringify({
          client_type: provider,
          access_token: tok,
          new_password: 'NewPassword#2026',
        }),
      }),
      deps
    )
    assert(wrongProvRec.status === 401 || wrongProvRec.status === 403, `Owner recovery must reject ${provider}:7681631 (got ${wrongProvRec.status})`)
  }

  // 5. Dedicated OWNER_RECOVERY_SECRET + verified anilist:7681631 + spoofed linked_user_id -> 403
  const spoofRec = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/owner-recovery`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-recovery-key': TEST_ENV.OWNER_RECOVERY_SECRET,
      },
      body: JSON.stringify({
        client_type: 'anilist',
        access_token: 'owner-token',
        linked_user_id: '11111',
        new_password: 'NewPassword#2026',
      }),
    }),
    deps
  )
  assertEquals(spoofRec.status, 403, 'Owner recovery must reject mismatched client-supplied linked_user_id')

  // 6. Legitimate recovery with dedicated OWNER_RECOVERY_SECRET + verified anilist:7681631 -> 200
  const okRec = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/owner-recovery`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-recovery-key': TEST_ENV.OWNER_RECOVERY_SECRET,
      },
      body: JSON.stringify({
        client_type: 'anilist',
        access_token: 'owner-token',
        new_password: 'RecoveredOwnerPassword#2',
      }),
    }),
    deps
  )
  assertEquals(okRec.status, 200)
})

// =====================================================================
// 8. REGRESSION TESTS — BLOCKER 4: MUTUALLY EXCLUSIVE MIGRATION FLAGS
// =====================================================================

registerTest('blocker-4 workflow: hikaru-deploy.yml rejects simultaneous dry_run_migrations + run_migrations in both shell guard and step conditions', async () => {
  const wf = await readRepoFile('.github/workflows/hikaru-deploy.yml')

  // Extract the exact bash script from "Verify Hikaru target isolation"
  const guardMatch = wf.match(/- name: Verify Hikaru target isolation[\s\S]*?run: \|\n([\s\S]*?)\n\s+- name: Checkout repository/)
  assert(guardMatch !== null, 'Could not locate Verify Hikaru target isolation run block')
  const guardScript = guardMatch[1].replace(/^ {10}/gm, '')

  const baseEnv = {
    CONFIRM_TARGET_REF: 'zlozrvndksllbijznuho',
    SUPABASE_PROJECT_REF: 'zlozrvndksllbijznuho',
    SUPABASE_ACCESS_TOKEN: 'test-placeholder-token',
    SUPABASE_DB_PASSWORD: 'test-placeholder-password',
    DEPLOY_FUNCTIONS: 'false',
  }

  // Case 1: BOTH dry_run_migrations=true AND run_migrations=true -> MUST FAIL (exit 1) before any migration step
  const bothTrue = await runBash(guardScript, {
    ...baseEnv,
    DRY_RUN_MIGRATIONS: 'true',
    RUN_MIGRATIONS: 'true',
  })
  assertEquals(bothTrue.code, 1, 'Dispatch with both dry_run_migrations=true and run_migrations=true must exit 1')
  assert(
    bothTrue.stdout.toLowerCase().includes('mutually exclusive'),
    `Expected mutually exclusive abort message, got: ${bothTrue.stdout}`
  )

  // Case 2: dry_run_migrations=true, run_migrations=false -> passes guard (exit 0)
  const dryOnly = await runBash(guardScript, {
    ...baseEnv,
    DRY_RUN_MIGRATIONS: 'true',
    RUN_MIGRATIONS: 'false',
  })
  assertEquals(dryOnly.code, 0, `Dry-run only should pass guard, got stderr=${dryOnly.stderr} stdout=${dryOnly.stdout}`)

  // Case 3: dry_run_migrations=false, run_migrations=true -> passes guard (exit 0)
  const runOnly = await runBash(guardScript, {
    ...baseEnv,
    DRY_RUN_MIGRATIONS: 'false',
    RUN_MIGRATIONS: 'true',
  })
  assertEquals(runOnly.code, 0, `Run-migrations only should pass guard, got stderr=${runOnly.stderr} stdout=${runOnly.stdout}`)

  // Case 4: dry_run_migrations=false, run_migrations=false -> exits 0 ("Nothing selected")
  const neither = await runBash(guardScript, {
    ...baseEnv,
    DRY_RUN_MIGRATIONS: 'false',
    RUN_MIGRATIONS: 'false',
  })
  assertEquals(neither.code, 0)
  assert(neither.stdout.includes('Nothing selected to deploy'))

  // Also verify step-level `if:` expressions enforce mutual exclusion across all 4 boolean pairs
  const dryIfMatch = wf.match(/- name: Dry-run Database Migrations\n\s+if:\s*(.+)/)
  const applyIfMatch = wf.match(/- name: Apply Database Migrations\n\s+if:\s*(.+)/)
  assert(dryIfMatch !== null && applyIfMatch !== null, 'Could not locate migration step if: conditions')

  const evalStepIf = (expr: string, dryRun: boolean, runMig: boolean): boolean => {
    const normalized = expr.trim()
    if (normalized === 'inputs.dry_run_migrations == true && inputs.run_migrations != true') {
      return dryRun === true && runMig !== true
    }
    if (normalized === 'inputs.run_migrations == true && inputs.dry_run_migrations != true') {
      return runMig === true && dryRun !== true
    }
    throw new Error(`Unexpected migration step if expression: ${normalized}`)
  }

  // (true, true): NEITHER step can execute!
  assertEquals(evalStepIf(dryIfMatch[1], true, true), false)
  assertEquals(evalStepIf(applyIfMatch[1], true, true), false)
  // (true, false): ONLY Dry-run executes!
  assertEquals(evalStepIf(dryIfMatch[1], true, false), true)
  assertEquals(evalStepIf(applyIfMatch[1], true, false), false)
  // (false, true): ONLY Apply executes!
  assertEquals(evalStepIf(dryIfMatch[1], false, true), false)
  assertEquals(evalStepIf(applyIfMatch[1], false, true), true)
  // (false, false): NEITHER executes!
  assertEquals(evalStepIf(dryIfMatch[1], false, false), false)
  assertEquals(evalStepIf(applyIfMatch[1], false, false), false)

  // Defense-in-depth shell guard inside Apply Database Migrations itself refuses execution if DRY_RUN_MIGRATIONS=true
  const applyRunMatch = wf.match(/- name: Apply Database Migrations[\s\S]*?run: \|\n([\s\S]*?)\n\s+- name: Deploy Edge Functions/)
  assert(applyRunMatch !== null, 'Could not locate Apply Database Migrations run block')
  const applyScript = applyRunMatch[1].replace(/^ {10}/gm, '')
  const applyGuardWithDryRun = await runBash(applyScript, {
    ...baseEnv,
    DRY_RUN_MIGRATIONS: 'true',
    RUN_MIGRATIONS: 'true',
  })
  assertEquals(applyGuardWithDryRun.code, 1, 'Apply Database Migrations shell guard must abort if DRY_RUN_MIGRATIONS=true')
  assert(applyGuardWithDryRun.stdout.includes('refusing to apply migrations'))
})

registerTest('Phase 2 regression: Discord handlers use platform_type, staff-gated profile privacy, provider-scoped purge, and 053 revokes get_user_points_cached', async () => {
  const modSrc = await readRepoFile('supabase/functions/discord/handlers/mod.ts')
  const mgmtSrc = await readRepoFile('supabase/functions/discord/handlers/management.ts')
  const profSrc = await readRepoFile('supabase/functions/discord/handlers/profile.ts')
  const sql053 = await readRepoFile('supabase/migrations/053_hikaru_rls_and_security_hardening.sql')

  // discord_users schema column is platform_type (not platform)
  assert(modSrc.includes('registration?.platform_type || registration?.platform'), 'mod.ts must read registration.platform_type')
  assert(!/getUserRole\(supabase,\s*registration\.platform\b/.test(modSrc), 'mod.ts must not pass bare registration.platform to getUserRole')
  assert(mgmtSrc.includes('registration?.platform_type || registration?.platform'), 'management.ts must read registration.platform_type')
  assert(!mgmtSrc.includes('comment.user_id === registration.platform_user_id'), 'management.ts must not compare bare comment.user_id without provider')

  // profile.ts must not hardcode staff = true and must sanitize public points & use resolveEffectiveTargetRole
  assert(!profSrc.includes('const staff = true'), 'profile.ts must never hardcode staff = true')
  assert(profSrc.includes('const staff = isStaff(userRole)'), 'profile.ts must compute staff via isStaff(userRole)')
  assert(profSrc.includes("if (staff && want('moderation'))"), 'profile.ts must gate moderation section on staff')
  assert(profSrc.includes('sanitizePublicUserPointsData'), 'profile.ts must sanitize public points output')
  assert(profSrc.includes('resolveEffectiveTargetRole(supabase, r.commentum_client_type, r.commentum_user_id, r.commentum_user_role)'), 'profile.ts /note and /purge must check resolveEffectiveTargetRole')
  assert(profSrc.includes(".in('client_type', targetClientVariants)"), 'profile.ts /purge must scope comment deletion by provider')

  // 053 must revoke get_user_points_cached and guard INSERT on owner_users + PK mutation on anilist:7681631
  assert(sql053.includes('REVOKE ALL ON FUNCTION public.get_user_points_cached(TEXT, TEXT) FROM PUBLIC, anon, authenticated;'), '053 must revoke get_user_points_cached from public roles')
  assert(sql053.includes('BEFORE INSERT OR UPDATE OR DELETE ON public.config'), '053 must guard INSERT as well as UPDATE/DELETE on config.owner_users')
  assert(sql053.includes("Cannot reassign provider or user_id of protected global owner user record"), '053 must prevent reassigning anilist:7681631 row identity')
})


registerTest('final-audit blocker: verifyAdmin strictly rejects SUPABASE_SERVICE_ROLE_KEY via all headers, body fields, and Bearer', async () => {
  const sb = createMockSupabase()
  const deps = makeDeps(sb)

  // Bootstrap legitimate Global Owner first
  const setupRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-setup-key': TEST_ENV.DASHBOARD_SETUP_SECRET,
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({
        client_type: 'anilist',
        username: 'hikaru_owner',
        password: 'ValidPassword#2026',
      }),
    }),
    deps
  )
  assertEquals(setupRes.status, 201)
  const ownerSession = (await setupRes.json()).token

  // Create one staff member so PATCH/DELETE targets exist
  const createStaffRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerSession}`,
      },
      body: JSON.stringify({
        username: 'mod_alpha',
        password: 'ModPassword#2026',
        role: 'moderator',
        linked_client_type: 'anilist',
        linked_user_id: '5555',
      }),
    }),
    deps
  )
  assertEquals(createStaffRes.status, 201)
  const modId = (await createStaffRes.json()).staff.id

  const svcKey = TEST_ENV.SUPABASE_SERVICE_ROLE_KEY

  // Attempt 1: x-admin-key header with SUPABASE_SERVICE_ROLE_KEY on staff & announcement endpoints
  for (const [method, path, body] of [
    ['GET', '/staff', undefined],
    ['POST', '/staff', { username: 'evil_owner', password: 'EvilPassword#2026', role: 'owner' }],
    ['PATCH', `/staff/${modId}`, { role: 'owner' }],
    ['DELETE', `/staff/${modId}`, undefined],
    ['POST', '', { title: 'Spoofed', short_description: 'Spoofed', full_content: 'Spoofed' }],
    ['GET', '?status=all', undefined],
  ] as Array<[string, string, unknown]>) {
    const res = await handleAnnouncementsRequest(
      new Request(`${BASE}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'x-admin-key': svcKey,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
      deps
    )
    assert(
      res.status === 401 || res.status === 403,
      `x-admin-key=SERVICE_ROLE must be rejected on ${method} ${path}, got ${res.status}`
    )
  }

  // Attempt 2: x-announcement-key header with SUPABASE_SERVICE_ROLE_KEY
  const annKeyHeaderRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff`, {
      method: 'GET',
      headers: { 'x-announcement-key': svcKey },
    }),
    deps
  )
  assert(annKeyHeaderRes.status === 401 || annKeyHeaderRes.status === 403, `x-announcement-key=SERVICE_ROLE must be rejected, got ${annKeyHeaderRes.status}`)

  // Attempt 3: Authorization: Bearer SUPABASE_SERVICE_ROLE_KEY
  const bearerRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${svcKey}` },
    }),
    deps
  )
  assert(bearerRes.status === 401 || bearerRes.status === 403, `Bearer SERVICE_ROLE must be rejected, got ${bearerRes.status}`)

  // Attempt 4: JSON body admin_key / announcement_key with SUPABASE_SERVICE_ROLE_KEY
  for (const field of ['admin_key', 'announcement_key']) {
    const bodyKeyStaff = await handleAnnouncementsRequest(
      new Request(`${BASE}/staff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          [field]: svcKey,
          username: 'evil_body_owner',
          password: 'EvilPassword#2026',
          role: 'owner',
        }),
      }),
      deps
    )
    assert(bodyKeyStaff.status === 401 || bodyKeyStaff.status === 403, `body.${field}=SERVICE_ROLE must be rejected on POST /staff, got ${bodyKeyStaff.status}`)

    const bodyKeyCreate = await handleAnnouncementsRequest(
      new Request(`${BASE}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          [field]: svcKey,
          title: 'Spoofed',
          short_description: 'Spoofed',
          full_content: 'Spoofed',
        }),
      }),
      deps
    )
    assertEquals(bodyKeyCreate.status, 401, `body.${field}=SERVICE_ROLE must be rejected on POST /announcements`)
  }

  // Verify zero unauthorized state changes occurred
  assertEquals(sb.tables.dashboard_users.length, 2)
  assertEquals(sb.tables.announcements.length, 0)
})

registerTest('final-audit scoping: ANNOUNCEMENT_API_KEY and ADMIN_SECRET work for announcements (role=admin) and are strictly 403 on /staff', async () => {
  const sb = createMockSupabase()
  const annApiKey = 'test-dedicated-announcement-api-key-98765'
  const deps = makeDeps(sb, { ...TEST_ENV, ANNOUNCEMENT_API_KEY: annApiKey })

  // Seed one owner + one staff member via legitimate owner setup
  const setupRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-setup-key': TEST_ENV.DASHBOARD_SETUP_SECRET,
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({
        client_type: 'anilist',
        username: 'hikaru_owner',
        password: 'ValidPassword#2026',
      }),
    }),
    deps
  )
  assertEquals(setupRes.status, 201)

  for (const [headerName, secretVal] of [
    ['x-announcement-key', annApiKey],
    ['x-admin-key', TEST_ENV.ADMIN_SECRET],
  ]) {
    // Legitimate announcement creation works (scoped to role='admin')
    const createRes = await handleAnnouncementsRequest(
      new Request(`${BASE}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [headerName]: secretVal,
        },
        body: JSON.stringify({
          app_id: 'hikaru',
          title: `Release via ${headerName}`,
          short_description: 'Automated release note',
          full_content: 'Full release details',
          publish: true,
        }),
      }),
      deps
    )
    assertEquals(createRes.status, 201, `${headerName} should be allowed to create announcements`)

    // Legitimate draft/all listing works
    const listAllRes = await handleAnnouncementsRequest(
      new Request(`${BASE}?status=all`, {
        method: 'GET',
        headers: { [headerName]: secretVal },
      }),
      deps
    )
    assertEquals(listAllRes.status, 200, `${headerName} should be allowed to list all announcements`)

    // Owner-only /staff endpoints MUST return 403 (never 'owner')
    for (const [method, path, payload] of [
      ['GET', '/staff', undefined],
      ['POST', '/staff', { username: 'escalated', password: 'EscPassword#2026', role: 'owner' }],
      ['PATCH', '/staff/1', { role: 'moderator' }],
      ['DELETE', '/staff/1', undefined],
    ] as Array<[string, string, unknown]>) {
      const staffRes = await handleAnnouncementsRequest(
        new Request(`${BASE}${path}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            [headerName]: secretVal,
          },
          body: payload !== undefined ? JSON.stringify(payload) : undefined,
        }),
        deps
      )
      assertEquals(staffRes.status, 403, `${headerName} must get 403 on ${method} ${path}`)
    }
  }

  // Malformed JSON on POST /announcements returns 400 (not 500)
  const badJsonRes = await handleAnnouncementsRequest(
    new Request(`${BASE}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-announcement-key': annApiKey,
      },
      body: '{invalid-json',
    }),
    deps
  )
  assertEquals(badJsonRes.status, 400)
})

registerTest('final-audit staff-lifecycle & session-hygiene: /auth/me omits token, rejects non-AniList staff links, and revokes old Commentum role on reassignment', async () => {
  const sb = createMockSupabase({
    commentum_users: [
      { id: 101, commentum_client_type: 'anilist', commentum_user_id: '4242', commentum_username: 'AniModOne', commentum_user_role: 'user' },
      { id: 102, commentum_client_type: 'anilist', commentum_user_id: '9999', commentum_username: 'AniModTwo', commentum_user_role: 'user' },
    ],
  })
  const deps = makeDeps(sb)

  const setupRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-setup-key': TEST_ENV.DASHBOARD_SETUP_SECRET,
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({
        client_type: 'anilist',
        username: 'hikaru_owner',
        password: 'ValidPassword#2026',
      }),
    }),
    deps
  )
  assertEquals(setupRes.status, 201)
  const ownerSession = (await setupRes.json()).token

  // /auth/me must NOT echo back the raw session token
  const meRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/me`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${ownerSession}` },
    }),
    deps
  )
  assertEquals(meRes.status, 200)
  const meBody = await meRes.json()
  assertEquals(meBody.user.token, undefined, '/auth/me must omit raw session token')
  assertEquals(meBody.user.role, 'owner')

  // Reject creating staff linked to removed MAL/Simkl providers
  for (const badProvider of ['mal', 'simkl']) {
    const badRes = await handleAnnouncementsRequest(
      new Request(`${BASE}/staff`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerSession}`,
        },
        body: JSON.stringify({
          username: `bad_${badProvider}_mod`,
          password: 'ModPassword#2026',
          role: 'moderator',
          linked_client_type: badProvider,
          linked_user_id: '4242',
        }),
      }),
      deps
    )
    assertEquals(badRes.status, 400, `Staff linking must reject unsupported provider ${badProvider}`)
  }

  // Create moderator linked to anilist:4242
  const createRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerSession}`,
      },
      body: JSON.stringify({
        username: 'mod_reassign',
        password: 'ModPassword#2026',
        role: 'moderator',
        linked_client_type: 'anilist',
        linked_user_id: '4242',
      }),
    }),
    deps
  )
  assertEquals(createRes.status, 201)
  const staffId = (await createRes.json()).staff.id

  const firstBefore = sb.tables.commentum_users.find(
    (u: Row) => u.commentum_client_type === 'anilist' && u.commentum_user_id === '4242'
  )
  assertEquals(firstBefore?.commentum_user_role, 'moderator')

  // Reassign staff link to anilist:9999 -> old anilist:4242 MUST be revoked back to 'user'
  const patchRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/staff/${staffId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerSession}`,
      },
      body: JSON.stringify({
        linked_client_type: 'anilist',
        linked_user_id: '9999',
      }),
    }),
    deps
  )
  assertEquals(patchRes.status, 200)

  const firstAfter = sb.tables.commentum_users.find(
    (u: Row) => u.commentum_client_type === 'anilist' && u.commentum_user_id === '4242'
  )
  const secondAfter = sb.tables.commentum_users.find(
    (u: Row) => u.commentum_client_type === 'anilist' && u.commentum_user_id === '9999'
  )
  assertEquals(firstAfter?.commentum_user_role, 'user', 'Previous linked identity must be demoted when staff link changes')
  assertEquals(secondAfter?.commentum_user_role, 'moderator', 'New linked identity must receive synced role')
  const modCfg = sb.tables.config.find((c: Row) => c.key === 'moderator_users')
  const modList: string[] = modCfg ? JSON.parse(modCfg.value) : []
  assert(!modList.includes('anilist:4242'), 'Previous linked identity must be removed from config.moderator_users')
  assert(modList.includes('anilist:9999'), 'New linked identity must be added to config.moderator_users')
})

registerTest('final-audit XSS & comment privacy: dashboard escapes untrusted HTML/URLs; 053 & media/comments protect private comment fields', async () => {
  const dashSrc = await readRepoFile('supabase/functions/announcements/dashboard.ts')
  const sql053 = await readRepoFile('supabase/migrations/053_hikaru_rls_and_security_hardening.sql')
  const mediaSrc = await readRepoFile('supabase/functions/media/index.ts')
  const commentsSrc = await readRepoFile('supabase/functions/comments/index.ts')

  // Dashboard XSS defenses
  assert(dashSrc.includes('function escapeHtml(value)'), 'dashboard.ts must define escapeHtml')
  assert(dashSrc.includes('function safeHttpUrl(value)'), 'dashboard.ts must define safeHttpUrl')
  assert(!dashSrc.includes("ADD_TAGS: ['span', 'img', 'iframe']"), 'DOMPurify must not allow iframe tags')
  assert(!dashSrc.includes("'onclick', 'width'"), 'DOMPurify must not allow onclick attributes')
  assert(dashSrc.includes("FORBID_TAGS: ['iframe', 'object', 'embed', 'script', 'style']"), 'DOMPurify must forbid dangerous tags')
  assert(dashSrc.includes("FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover']"), 'DOMPurify must forbid inline event attrs')
  assert(dashSrc.includes('<p>\' + escapeHtml(rawContent) + \'</p>'), 'Markdown catch fallback must escape rawContent')
  assert(dashSrc.includes('data-action="delete-staff"'), 'Staff remove button must use data-* delegation instead of inline onclick')
  assert(dashSrc.includes('data-action="open-analytics"'), 'Analytics button must use data-* delegation instead of inline onclick')
  assert(!dashSrc.includes('onclick="deleteStaffMember('), 'No inline onclick interpolation for deleteStaffMember')
  assert(!dashSrc.includes('onclick="openAnalyticsModal('), 'No inline onclick interpolation for openAnalyticsModal')

  // Migration 053 column-level comments privacy + internal table revokes
  assert(sql053.includes('REVOKE ALL ON public.comments FROM PUBLIC, anon, authenticated;'))
  assert(sql053.includes('REVOKE ALL ON public.media_id_map FROM PUBLIC, anon, authenticated;'))
  assert(sql053.includes('REVOKE ALL ON public.rate_limits FROM PUBLIC, anon, authenticated;'))

  const commentsGrantMatch = sql053.match(/GRANT SELECT \(([\s\S]*?)\) ON public\.comments TO anon, authenticated;/)
  assert(commentsGrantMatch !== null, '053 must have explicit column-level GRANT SELECT on public.comments')
  const grantedCommentCols = commentsGrantMatch[1].split(',').map((s) => s.trim()).filter(Boolean)
  for (const forbidden of [
    'ip_address',
    'user_agent',
    'reports',
    'report_status',
    'reported',
    'report_count',
    'moderated',
    'moderated_at',
    'moderated_by',
    'moderation_reason',
    'moderation_action',
    'deleted_by',
    'deleted_at',
    'edit_history',
  ]) {
    assert(
      !grantedCommentCols.includes(forbidden),
      `Private column "${forbidden}" must NOT be granted on public.comments to anon/authenticated`
    )
  }

  // Edge Function public response stripping
  for (const [name, src] of [['media/index.ts', mediaSrc], ['comments/index.ts', commentsSrc]]) {
    for (const field of ['reports', 'report_status', 'moderated_by', 'moderation_reason', 'moderation_action', 'deleted_by']) {
      assert(src.includes(`'${field}'`), `${name} FIELDS_TO_STRIP must include ${field}`)
    }
  }
  assert(mediaSrc.includes('reports: [],'), 'media/index.ts must not expose parsed reports publicly')
  assert(mediaSrc.includes('stripped.edit_history = null'), 'media/index.ts must clear edit_history on deleted comments')
  assert(mediaSrc.includes('stripped.user_id = null'), 'media/index.ts must clear user_id on deleted comments')
})

registerTest('final-audit authz & anti-abuse: provider-scoped comment deletion, catalog check, ad points cap, and moderation fail-closed', async () => {
  const usersSrc = await readRepoFile('supabase/functions/users/index.ts')
  const pointsSrc = await readRepoFile('supabase/functions/points/index.ts')
  const moderationSrc = await readRepoFile('supabase/functions/moderation/index.ts')
  const routerSrc = await readRepoFile('supabase/functions/announcements/router.ts')

  // router.ts verifyAdmin must NEVER reference SUPABASE_SERVICE_ROLE_KEY
  const verifyStart = routerSrc.indexOf('async function verifyAdmin(')
  assert(verifyStart !== -1)
  const verifyBlock = routerSrc.slice(verifyStart, verifyStart + 3500)
  assert(!verifyBlock.includes('SUPABASE_SERVICE_ROLE_KEY'), 'verifyAdmin must never reference SUPABASE_SERVICE_ROLE_KEY')

  // users/index.ts delete_comment_id and delete_all_comments must scope by both user_id and client_type
  const scopedDeleteMatches = usersSrc.match(/\.eq\('user_id', String\(target_user_id\)\)\s*\.in\('client_type', providerDbVariants\(target_client_type\)\)/g) || []
  assert(scopedDeleteMatches.length >= 4, `Expected >= 4 provider-scoped comment deletion guards in users/index.ts, got ${scopedDeleteMatches.length}`)
  assert(usersSrc.includes("JSON.stringify({ error: 'Customization not found' })"), 'handleUnlockCustomization must reject unknown catalog IDs with 404')

  // points/index.ts claim_ad_points must enforce a server-side maximum cap
  assert(pointsSrc.includes('max_points_per_ad_claim'), 'points/index.ts must read max_points_per_ad_claim cap')
  assert(pointsSrc.includes("error: 'amount_exceeds_limit'"), 'points/index.ts must reject excessive client-supplied ad point claims')

  // moderation/index.ts must enforce provider disambiguation across all 6 user moderation handlers
  assert(moderationSrc.includes('async function resolveModerationTargets('), 'moderation/index.ts must define resolveModerationTargets')
  const targetCalls = moderationSrc.match(/await resolveModerationTargets\(/g) || []
  assertEquals(targetCalls.length, 6, 'All 6 user moderation handlers in moderation/index.ts must use resolveModerationTargets')
  assert(moderationSrc.includes('Invalid target_client_type (only anilist is supported)') && moderationSrc.includes('Multiple providers found for target_user_id'))
})
// ============================================================================
// FINAL AUDIT REGRESSION TESTS (Areas A, B, C, D, E, F, G)
// ============================================================================

async function runCmd(cmd: string, args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  if (isDeno) {
    const command = new (globalThis as any).Deno.Command(cmd, {
      args,
      cwd,
      stdout: 'piped',
      stderr: 'piped',
    })
    const out = await command.output()
    const dec = new TextDecoder()
    return {
      code: out.code,
      stdout: dec.decode(out.stdout),
      stderr: dec.decode(out.stderr),
    }
  }
  const cp = await import('node:child_process')
  const res = cp.spawnSync(cmd, args, { cwd, encoding: 'utf8' })
  return {
    code: res.status ?? 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  }
}

async function makeTempDir(prefix: string): Promise<string> {
  if (isDeno) {
    return await (globalThis as any).Deno.makeTempDir({ prefix })
  }
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

async function writeTextFile(pathStr: string, content: string): Promise<void> {
  if (isDeno) {
    const idx = pathStr.lastIndexOf('/')
    if (idx > 0) {
      await (globalThis as any).Deno.mkdir(pathStr.slice(0, idx), { recursive: true })
    }
    await (globalThis as any).Deno.writeTextFile(pathStr, content)
    return
  }
  const fs = await import('node:fs/promises')
  const path = await import('node:path')
  await fs.mkdir(path.dirname(pathStr), { recursive: true })
  await fs.writeFile(pathStr, content, 'utf8')
}

async function readTextFile(pathStr: string): Promise<string> {
  if (isDeno) {
    return await (globalThis as any).Deno.readTextFile(pathStr)
  }
  const fs = await import('node:fs/promises')
  return await fs.readFile(pathStr, 'utf8')
}

async function removeDir(pathStr: string): Promise<void> {
  if (isDeno) {
    await (globalThis as any).Deno.remove(pathStr, { recursive: true })
    return
  }
  const fs = await import('node:fs/promises')
  await fs.rm(pathStr, { recursive: true, force: true })
}

registerTest('Area A: migration 0351 has no destructive blanket frame DELETE and all 8 renamed migrations are idempotent', async () => {
  const s0351 = await readRepoFile('supabase/migrations/0351_seed_customizations.sql')
  assert(
    !/^\s*DELETE\s+FROM\s+public\.customizations_catalog/im.test(s0351),
    '0351_seed_customizations.sql must NOT execute an unconditional DELETE FROM public.customizations_catalog'
  )
  assert(
    s0351.includes('ON CONFLICT (id) DO UPDATE'),
    '0351_seed_customizations.sql must use idempotent ON CONFLICT (id) DO UPDATE'
  )

  const idempotencyChecks: Array<[string, string[]]> = [
    ['supabase/migrations/0250_expand_notification_preferences.sql', ['ADD COLUMN IF NOT EXISTS']],
    ['supabase/migrations/0251_dantotsu_mod_tokens.sql', ['CREATE TABLE IF NOT EXISTS', 'DROP POLICY IF EXISTS']],
    ['supabase/migrations/0310_drop_comments_media_type_check.sql', ['DROP CONSTRAINT IF EXISTS']],
    ['supabase/migrations/0311_user_points_leaderboard_rank.sql', ['CREATE OR REPLACE FUNCTION']],
    ['supabase/migrations/0330_sync_user_role_to_comments.sql', ['CREATE OR REPLACE FUNCTION', 'DROP TRIGGER IF EXISTS']],
    ['supabase/migrations/0331_decorations_enabled_flag.sql', ['ON CONFLICT (key) DO NOTHING']],
    ['supabase/migrations/0350_customizations_catalog.sql', ['CREATE TABLE IF NOT EXISTS', 'DROP POLICY IF EXISTS', 'ADD COLUMN IF NOT EXISTS']],
  ]
  for (const [file, markers] of idempotencyChecks) {
    const sql = await readRepoFile(file)
    for (const marker of markers) {
      assert(sql.includes(marker), `${file} missing idempotency guard: ${marker}`)
    }
  }
})

registerTest('Area B: real git merge with merge.ours.driver true preserves protected Hikaru files and halts on non-protected conflicts', async () => {
  const gitattributes = await readRepoFile('.gitattributes')
  const upstreamSyncWf = await readRepoFile('.github/workflows/upstream-sync.yml')
  assert(
    upstreamSyncWf.includes('git config merge.ours.driver true'),
    'upstream-sync.yml must configure git config merge.ours.driver true before merging'
  )

  const tmpDir = await makeTempDir('hikaru-merge-ours-')
  try {
    const git = async (...args: string[]) => {
      const res = await runCmd('git', args, tmpDir)
      return res
    }

    assertEquals((await git('init', '-b', 'main')).code, 0)
    assertEquals((await git('config', 'user.email', 'test@hikaru.local')).code, 0)
    assertEquals((await git('config', 'user.name', 'Hikaru Test')).code, 0)
    // Match exact driver config in .github/workflows/upstream-sync.yml
    assertEquals((await git('config', 'merge.ours.driver', 'true')).code, 0)

    // Base commit shared between origin and upstream
    await writeTextFile(`${tmpDir}/.gitattributes`, gitattributes)
    await writeTextFile(`${tmpDir}/hikaru/config.json`, '{"projectRef":"base"}\n')
    await writeTextFile(`${tmpDir}/.github/workflows/Deployv2.yml`, 'name: Base\n')
    await writeTextFile(`${tmpDir}/supabase/functions/ping/index.ts`, 'export const v = "base"\n')
    assertEquals((await git('add', '-A')).code, 0)
    assertEquals((await git('commit', '-m', 'base')).code, 0)

    // Upstream branch makes conflicting edits to BOTH protected Hikaru files and a normal file
    assertEquals((await git('checkout', '-b', 'upstream-protected-only')).code, 0)
    await writeTextFile(`${tmpDir}/hikaru/config.json`, '{"projectRef":"upstream-overwrite"}\n')
    await writeTextFile(`${tmpDir}/.github/workflows/Deployv2.yml`, 'name: Upstream Auto Deploy\n')
    assertEquals((await git('add', '-A')).code, 0)
    assertEquals((await git('commit', '-m', 'upstream modifies protected files')).code, 0)

    assertEquals((await git('checkout', '-b', 'upstream-unprotected-conflict')).code, 0)
    await writeTextFile(`${tmpDir}/supabase/functions/ping/index.ts`, 'export const v = "upstream"\n')
    assertEquals((await git('add', '-A')).code, 0)
    assertEquals((await git('commit', '-m', 'upstream modifies unprotected file')).code, 0)

    // Hikaru main customizes protected files AND the normal file
    assertEquals((await git('checkout', 'main')).code, 0)
    await writeTextFile(`${tmpDir}/hikaru/config.json`, '{"projectRef":"zlozrvndksllbijznuho"}\n')
    await writeTextFile(`${tmpDir}/.github/workflows/Deployv2.yml`, 'name: Disabled for Hikaru\n')
    await writeTextFile(`${tmpDir}/supabase/functions/ping/index.ts`, 'export const v = "hikaru"\n')
    assertEquals((await git('add', '-A')).code, 0)
    assertEquals((await git('commit', '-m', 'hikaru customizations')).code, 0)

    // Case 1: Merging conflicting changes to protected files succeeds and keeps Hikaru versions intact
    const mergeProtected = await git('merge', '--no-commit', '--no-ff', 'upstream-protected-only')
    assertEquals(mergeProtected.code, 0, `Expected clean merge=ours resolution, got stderr: ${mergeProtected.stderr}`)
    assertEquals(
      await readTextFile(`${tmpDir}/hikaru/config.json`),
      '{"projectRef":"zlozrvndksllbijznuho"}\n'
    )
    assertEquals(
      await readTextFile(`${tmpDir}/.github/workflows/Deployv2.yml`),
      'name: Disabled for Hikaru\n'
    )
    await git('merge', '--abort')

    // Case 2: Merging a conflicting non-protected file MUST halt with conflict
    const mergeUnprotected = await git('merge', '--no-commit', '--no-ff', 'upstream-unprotected-conflict')
    assert(mergeUnprotected.code !== 0, 'Expected merge conflict on unprotected file to fail closed')
    const conflicted = (await git('ls-files', '-u')).stdout
    assert(
      conflicted.includes('supabase/functions/ping/index.ts'),
      `Expected ping/index.ts in unmerged conflicts, got: ${conflicted}`
    )
    // Even during conflict, protected files still kept Hikaru versions
    assertEquals(
      await readTextFile(`${tmpDir}/hikaru/config.json`),
      '{"projectRef":"zlozrvndksllbijznuho"}\n'
    )
  } finally {
    await removeDir(tmpDir)
  }
})

registerTest('Area C: AniList-only provider-qualified voting rejects MAL/SIMKL and safely migrates legacy bare keys', async () => {
  // 1. AniList users vote independently with provider-qualified keys
  let state = applyProviderVote({
    rawUserVotes: '{}',
    upvotes: 0,
    downvotes: 0,
    voterProvider: 'anilist',
    voterUserId: '123',
    commentClientType: 'anilist',
    voteType: 'upvote',
  })
  assertEquals(state.qualifiedKey, 'anilist:123')
  assertEquals(state.upvotes, 1)
  assertEquals(state.downvotes, 0)
  assertEquals(state.voteScore, 1)
  assertEquals(state.userVotes, { 'anilist:123': 'upvote' })

  // Unsupported providers (MAL, MyAnimeList, SIMKL) are strictly rejected
  for (const badProvider of ['mal', 'myanimelist', 'simkl']) {
    let threw = false
    try {
      applyProviderVote({
        rawUserVotes: state.userVotes,
        upvotes: state.upvotes,
        downvotes: state.downvotes,
        voterProvider: badProvider,
        voterUserId: '123',
        commentClientType: 'anilist',
        voteType: 'upvote',
      })
    } catch {
      threw = true
    }
    assertEquals(threw, true, `applyProviderVote must reject unsupported provider ${badProvider}`)
  }

  // Second AniList user downvotes independently
  state = applyProviderVote({
    rawUserVotes: state.userVotes,
    upvotes: state.upvotes,
    downvotes: state.downvotes,
    voterProvider: 'anilist',
    voterUserId: '456',
    commentClientType: 'anilist',
    voteType: 'downvote',
  })
  assertEquals(state.qualifiedKey, 'anilist:456')
  assertEquals(state.upvotes, 1)
  assertEquals(state.downvotes, 1)
  assertEquals(state.voteScore, 0)
  assertEquals(state.userVotes, { 'anilist:123': 'upvote', 'anilist:456': 'downvote' })

  // Removing vote for anilist:123 leaves anilist:456 untouched
  state = applyProviderVote({
    rawUserVotes: state.userVotes,
    upvotes: state.upvotes,
    downvotes: state.downvotes,
    voterProvider: 'anilist',
    voterUserId: '123',
    commentClientType: 'anilist',
    voteType: 'remove',
  })
  assertEquals(state.nextVote, null)
  assertEquals(state.upvotes, 0)
  assertEquals(state.downvotes, 1)
  assertEquals(state.voteScore, -1)
  assertEquals(state.userVotes, { 'anilist:456': 'downvote' })

  // Removing again is a safe no-op (never decrements below 0)
  state = applyProviderVote({
    rawUserVotes: state.userVotes,
    upvotes: state.upvotes,
    downvotes: state.downvotes,
    voterProvider: 'anilist',
    voterUserId: '123',
    commentClientType: 'anilist',
    voteType: 'remove',
  })
  assertEquals(state.upvotes, 0)
  assertEquals(state.downvotes, 1)

  // 2. Legacy bare-key safe same-provider migration for AniList
  const legacyRaw = JSON.stringify({ '123': 'upvote' })
  const anilistMigrate = applyProviderVote({
    rawUserVotes: legacyRaw,
    upvotes: 1,
    downvotes: 0,
    voterProvider: 'anilist',
    voterUserId: '123',
    commentClientType: 'anilist',
    voteType: 'downvote',
  })
  assertEquals(anilistMigrate.migratedLegacyKey, true)
  assertEquals(anilistMigrate.currentVote, 'upvote')
  assertEquals(anilistMigrate.nextVote, 'downvote')
  assertEquals(anilistMigrate.upvotes, 0)
  assertEquals(anilistMigrate.downvotes, 1)
  assertEquals(anilistMigrate.voteScore, -1)
  assertEquals(anilistMigrate.userVotes, { 'anilist:123': 'downvote' })

  // Malformed JSON never throws
  assertEquals(parseUserVotesMap('{bad json'), {})

  // Source wiring invariants in votes/comments/reports
  const votesSrc = await readRepoFile('supabase/functions/votes/index.ts')
  const commentsSrc = await readRepoFile('supabase/functions/comments/index.ts')
  const reportsSrc = await readRepoFile('supabase/functions/reports/index.ts')
  assert(votesSrc.includes('applyProviderVote('), 'votes/index.ts must delegate to applyProviderVote')
  assert(votesSrc.includes('vote:min:${qualifiedVoterKey}'), 'votes rate limit must be provider-qualified')
  assert(votesSrc.includes('isSameProviderIdentity(comment.client_type, comment.user_id, verifiedUser.provider, user_id)'), 'votes self-vote FCM check must be provider-aware')
  assert(commentsSrc.includes('edit:hr:${effectiveClientType}:${user_id}'), 'comments edit rate limit must be provider-qualified')
  assert(reportsSrc.includes('report:min:${reporterScope}'), 'reports rate limit must be provider-qualified')
})

registerTest('Area E: database owner protection triggers serialize concurrent mutations with advisory locks and FOR UPDATE', async () => {
  const sql053 = await readRepoFile('supabase/migrations/053_hikaru_rls_and_security_hardening.sql')

  // Verify trigger serialization in SQL
  const lockMatches = sql053.match(/PERFORM pg_advisory_xact_lock\(hashtext\('hikaru_protect_dashboard_owners'\)\);/g) || []
  assertEquals(lockMatches.length, 2, 'protect_last_dashboard_owner must acquire pg_advisory_xact_lock in both DELETE and UPDATE branches')
  const forUpdateMatches = sql053.match(/FOR UPDATE\s*\)\s*AS remaining_active_owners;/g) || []
  assertEquals(forUpdateMatches.length, 2, 'protect_last_dashboard_owner must lock remaining active owner rows with FOR UPDATE in both branches')
  assert(sql053.includes("PERFORM pg_advisory_xact_lock(hashtext('hikaru_protect_global_owner_config'));"))
  assert(sql053.includes("PERFORM pg_advisory_xact_lock(hashtext('hikaru_protect_global_owner_user'));"))
  assert(sql053.includes("LOWER(TRIM(COALESCE(OLD.commentum_client_type, ''))) = 'anilist'"))

  // Behavioral simulation of concurrent deactivation of two active owners with serialized lock
  const activeOwners = new Set<number>([1, 2])
  let lockChain = Promise.resolve()
  const serializedDeactivateOwner = (id: number): Promise<boolean> => {
    const run = async (): Promise<boolean> => {
      const remaining = [...activeOwners].filter((oid) => oid !== id).length
      // Yield inside critical section to prove lock serialization holds across awaits
      await new Promise((r) => setTimeout(r, 5))
      if (remaining === 0) {
        throw new Error('Cannot demote or deactivate the last active global owner account')
      }
      activeOwners.delete(id)
      return true
    }
    const next = lockChain.then(run, run)
    lockChain = next.then(() => undefined, () => undefined)
    return next
  }

  const results = await Promise.allSettled([
    serializedDeactivateOwner(1),
    serializedDeactivateOwner(2),
  ])
  const fulfilled = results.filter((r) => r.status === 'fulfilled')
  const rejected = results.filter((r) => r.status === 'rejected')
  assertEquals(fulfilled.length, 1, 'Exactly one concurrent owner deactivation may succeed')
  assertEquals(rejected.length, 1, 'Second concurrent owner deactivation must fail closed')
  assertEquals(activeOwners.size, 1, 'At least one active owner must always remain')
})

registerTest('Area F & G: strict Supabase project/Storage isolation, disabled upstream auto-deploy workflows, and Edge Function hardening', async () => {
  // 1. Verify legacy upstream workflows are neutralized (no push/schedule triggers, if: false)
  for (const wf of [
    '.github/workflows/Deployv2.yml',
    '.github/workflows/selfhosted.yml',
    '.github/workflows/Migrate.yml',
    '.github/workflows/Secrets.yml',
    '.github/workflows/sync-mappings.yml',
  ]) {
    const txt = await readRepoFile(wf)
    assert(!/^\s*push\s*:/m.test(txt), `${wf} must not trigger on push`)
    assert(!/^\s*schedule\s*:/m.test(txt), `${wf} must not trigger on schedule`)
    assert(txt.includes('if: false'), `${wf} must disable execution with if: false`)
  }

  // 2. Verify zero Supabase Storage bucket creation/sharing code exists in config & migrations
  const cfgJson = JSON.parse(await readRepoFile('hikaru/config.json'))
  assertEquals(cfgJson.supabase.projectRef, 'zlozrvndksllbijznuho')
  assertEquals(cfgJson.supabase.isolation.createsOrConfiguresStorageBuckets, false)
  assertEquals(cfgJson.supabase.isolation.sharedStorageBucketsWithOtherProjects, false)

  // 3. Verify PostgREST filter sanitization & error-leak hardening in Edge Functions
  const searchSrc = await readRepoFile('supabase/functions/discord/handlers/search.ts')
  assert(searchSrc.includes("replace(/[,()\"'\\r\\n]/g, '')"), 'discord/handlers/search.ts must strip PostgREST .or() metacharacters')

  const notifSrc = await readRepoFile('supabase/functions/notifications/index.ts')
  assert(!notifSrc.includes('.or(`client_type.eq.${client_type}'), 'notifications/index.ts must use parameterized .in() instead of raw .or() interpolation')

  // Verify removed Dantotsu & cross-tracker files do not exist
  for (const removedPath of [
    'supabase/functions/dantotsu-sync/index.ts',
    'supabase/functions/shared/dantotsuClient.ts',
    'supabase/functions/shared/mediaMapping.ts',
    'scripts/sync_media_mappings.py',
  ]) {
    let exists = true
    try {
      await readRepoFile(removedPath)
    } catch {
      exists = false
    }
    assertEquals(exists, false, `${removedPath} must be removed`)
  }

  // Verify migration 054 AniList-only clean reset invariants
  const sql054 = await readRepoFile('supabase/migrations/054_hikaru_clean_anilist_reset.sql')
  for (const req054 of [
    'DELETE FROM public.comments',
    'DELETE FROM public.commentum_users',
    'DROP TABLE IF EXISTS public.dantotsu_id_mappings CASCADE;',
    'DROP TABLE IF EXISTS public.dantotsu_media_cache CASCADE;',
    'DROP TABLE IF EXISTS public.dantotsu_sync_meta CASCADE;',
    'DROP TABLE IF EXISTS public.dantotsu_mod_tokens CASCADE;',
    'DROP TABLE IF EXISTS public.media_id_map CASCADE;',
    'comments_anilist_only_check',
    'commentum_users_anilist_only_check',
    'discord_users_anilist_only_check',
    'anilist:7681631',
  ]) {
    assert(sql054.includes(req054), `054_hikaru_clean_anilist_reset.sql must include: ${req054}`)
  }

  const healthSrc = await readRepoFile('supabase/functions/health/index.ts')
  assert(!healthSrc.includes('err.message'), 'health/index.ts must not echo raw err.message')

  const discSrc = await readRepoFile('supabase/functions/discord/index.ts')
  assert(!discSrc.includes('details: error.message'), 'discord/index.ts must not echo raw error.message')

  const mediaSrc = await readRepoFile('supabase/functions/media/index.ts')
  assert(mediaSrc.includes("'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'"), 'media/index.ts CORS must include authorization, x-client-info, apikey')
})
