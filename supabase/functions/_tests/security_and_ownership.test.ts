import { handleAnnouncementsRequest } from '../announcements/router.ts'
import {
  canModerate,
  canAssignRole,
  getUserRole,
  resolveEffectiveTargetRole,
  isProtectedOwnerId,
  isGlobalOwner,
  extractAuthToken,
  constantTimeEqual,
  highestRole,
} from '../shared/auth.ts'
import { normalizeClientType } from '../shared/clientAuth.ts'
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
      { key: 'owner_users', value: JSON.stringify(['7681631']) },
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

const TEST_TOKENS: Record<string, { provider: 'anilist'; provider_user_id: string; username: string; avatar_url?: string }> = {
  'anilist:owner-token': { provider: 'anilist', provider_user_id: '7681631', username: 'San121w', avatar_url: undefined },
  'anilist:user1-token': { provider: 'anilist', provider_user_id: '11111', username: 'AliceAnime', avatar_url: undefined },
  'anilist:user2-token': { provider: 'anilist', provider_user_id: '22222', username: 'BobManga', avatar_url: undefined },
  'anilist:superadmin-token': { provider: 'anilist', provider_user_id: '33333', username: 'SuperMod', avatar_url: undefined },
}

const mockVerifyToken = async (clientType: string, token: string) => {
  const key = `${normalizeClientType(clientType)}:${token}`
  return TEST_TOKENS[key] || null
}

const TEST_ENV: Record<string, string> = {
  OWNER_RECOVERY_SECRET: 'hikaru-test-recovery-secret-987654321',
  ADMIN_SECRET: 'hikaru-test-admin-secret-123456789',
}

function makeDeps(supabase: any) {
  return {
    supabase,
    verifyClientToken: mockVerifyToken,
    getEnv: (k: string) => TEST_ENV[k],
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

  // Protected initial owner ID 7681631 always resolves to 'owner' even if DB row is stale
  assertEquals(isProtectedOwnerId('7681631'), true)
  assertEquals(isProtectedOwnerId('11111'), false)
  const sb = createMockSupabase()
  assertEquals(await resolveEffectiveTargetRole(sb, '7681631', 'user'), 'owner')
  assertEquals(highestRole('app_owner', 'owner'), 'owner')
  assertEquals(await getUserRole(sb, '7681631'), 'owner')
})

registerTest('ownership: initial owner setup, staff management, escalation blocking, session revocation, & last-owner guard', async () => {
  const sb = createMockSupabase({ announcements: sampleAnnouncements() })
  const deps = makeDeps(sb)

  // 1. Setup rejects short password (<8 chars)
  const shortPw = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': TEST_ENV.ADMIN_SECRET },
      body: JSON.stringify({ password: 'short' }),
    }),
    deps
  )
  assertEquals(shortPw.status, 400)

  // 2. Setup defaults cleanly to initial global owner hikaru / Hikaru / anilist:7681631 / San121w
  const setupRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': TEST_ENV.ADMIN_SECRET },
      body: JSON.stringify({ password: 'OwnerPassword#2026' }),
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

  // First bootstrap owner account
  const setupRes = await handleAnnouncementsRequest(
    new Request(`${BASE}/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': TEST_ENV.ADMIN_SECRET },
      body: JSON.stringify({ password: 'OldOwnerPassword#1' }),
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

registerTest('client-compat & helpers: normalizeClientType, extractAuthToken, constantTimeEqual, app IDs', () => {
  assertEquals(normalizeClientType('myanimelist'), 'mal')
  assertEquals(normalizeClientType('mal'), 'mal')
  assertEquals(normalizeClientType('AniList'), 'anilist')
  assertEquals(normalizeClientType('SIMKL'), 'simkl')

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
