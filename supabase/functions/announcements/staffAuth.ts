// Staff authentication and user management for Announcement Studio
// Supports PBKDF2 password hashing (100,000 iterations SHA-256)
// Provides dual storage: PostgreSQL dashboard_users table with config fallback

import { constantTimeEqual, isProtectedOwner, normalizeProvider, providerDbVariants, formatProviderIdentity, parseProviderIdentity } from '../shared/auth.ts'

export type DashboardRole = 'owner' | 'super_admin' | 'app_owner' | 'admin' | 'moderator'

export const ALLOWED_DASHBOARD_ROLES: readonly DashboardRole[] = [
  'owner',
  'super_admin',
  'app_owner',
  'admin',
  'moderator',
]

export interface DashboardUser {
  id: number
  username: string
  password_hash: string
  salt: string
  role: DashboardRole
  display_name: string
  avatar_url?: string
  linked_client_type?: string
  linked_user_id?: string
  linked_username?: string
  is_active: boolean
  created_at: string
  updated_at: string
  last_login_at?: string
}

export interface DashboardSession {
  token: string
  user_id: number
  username: string
  role: DashboardRole
  display_name: string
  avatar_url?: string
  linked_client_type?: string
  linked_user_id?: string
  expires_at: string
  created_at: string
}

// ------------------------------------
// Cryptographic Helpers (PBKDF2)
// ------------------------------------

export function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16)
  }
  return bytes
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')
}

export async function hashPassword(password: string, saltHex?: string): Promise<{ hash: string; salt: string }> {
  const salt = saltHex ? hexToBytes(saltHex) : crypto.getRandomValues(new Uint8Array(16))
  const enc = new TextEncoder()
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  )
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations: 100000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  )
  return {
    hash: bytesToHex(new Uint8Array(derivedBits)),
    salt: bytesToHex(salt),
  }
}

export async function verifyPassword(password: string, hash: string, salt: string): Promise<boolean> {
  if (!password || !hash || !salt) return false
  const computed = await hashPassword(password, salt)
  return constantTimeEqual(computed.hash, hash)
}

export function generateSessionToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return bytesToHex(bytes)
}

// ------------------------------------
// Dual Storage: Table with Config Fallback
// ------------------------------------

export async function getDashboardUsers(supabase: any): Promise<DashboardUser[]> {
  try {
    const { data, error } = await supabase
      .from('dashboard_users')
      .select('*')
      .order('id', { ascending: true })

    if (!error && Array.isArray(data)) {
      return data
    }
  } catch (_) {
    // Fall back to config table
  }

  try {
    const { data } = await supabase
      .from('config')
      .select('value')
      .eq('key', 'dashboard_staff_users')
      .single()

    if (data?.value) {
      return JSON.parse(data.value)
    }
  } catch (_) {}

  return []
}

export async function getDashboardUserByUsername(supabase: any, username: string): Promise<DashboardUser | null> {
  const users = await getDashboardUsers(supabase)
  const norm = username.trim().toLowerCase()
  return users.find(u => u.username.toLowerCase() === norm) || null
}

export async function saveDashboardUser(supabase: any, user: Partial<DashboardUser>): Promise<DashboardUser> {
  const now = new Date().toISOString()

  // Try database table first
  try {
    const dbPayload: Record<string, any> = { updated_at: now }
    if (user.username !== undefined) dbPayload.username = user.username
    if (user.password_hash !== undefined) dbPayload.password_hash = user.password_hash
    if (user.salt !== undefined) dbPayload.salt = user.salt
    if (user.role !== undefined) dbPayload.role = user.role
    if (user.display_name !== undefined) dbPayload.display_name = user.display_name
    if (user.avatar_url !== undefined) dbPayload.avatar_url = user.avatar_url
    if (user.linked_client_type !== undefined) dbPayload.linked_client_type = user.linked_client_type
    if (user.linked_user_id !== undefined) {
      dbPayload.linked_user_id = user.linked_user_id ? String(user.linked_user_id) : null
    }
    if (user.linked_username !== undefined) dbPayload.linked_username = user.linked_username
    if (user.is_active !== undefined) dbPayload.is_active = user.is_active
    if (user.last_login_at !== undefined) dbPayload.last_login_at = user.last_login_at

    if (user.id) {
      const { data, error } = await supabase
        .from('dashboard_users')
        .update(dbPayload)
        .eq('id', user.id)
        .select()
        .single()
      if (!error && data) return data
      if (error && error.message && error.message.toLowerCase().includes('last active global owner')) {
        throw new Error(error.message)
      }
    } else {
      const insertPayload: Record<string, any> = {
        username: user.username,
        password_hash: user.password_hash,
        salt: user.salt,
        role: user.role || 'moderator',
        display_name: user.display_name || user.username,
        avatar_url: user.avatar_url || null,
        linked_client_type: user.linked_client_type || null,
        linked_user_id: user.linked_user_id ? String(user.linked_user_id) : null,
        linked_username: user.linked_username || null,
        is_active: user.is_active !== undefined ? user.is_active : true,
        created_at: now,
        ...dbPayload
      }
      const { data, error } = await supabase
        .from('dashboard_users')
        .insert(insertPayload)
        .select()
        .single()
      if (!error && data) return data
    }
  } catch (err: any) {
    if (err?.message && err.message.toLowerCase().includes('last active global owner')) {
      throw err
    }
    // Fall back to config only when dashboard_users table is unavailable
  }

  // Config table fallback
  const users = await getDashboardUsers(supabase)
  let saved: DashboardUser

  if (user.id) {
    const idx = users.findIndex(u => u.id === user.id)
    if (idx !== -1) {
      saved = { ...users[idx], ...user, updated_at: now } as DashboardUser
      users[idx] = saved
    } else {
      saved = { ...user, updated_at: now } as DashboardUser
      users.push(saved)
    }
  } else {
    const nextId = users.length > 0 ? Math.max(...users.map(u => u.id || 0)) + 1 : 1
    saved = {
      id: nextId,
      username: user.username!,
      password_hash: user.password_hash!,
      salt: user.salt!,
      role: user.role || 'moderator',
      display_name: user.display_name || user.username!,
      avatar_url: user.avatar_url,
      linked_client_type: user.linked_client_type,
      linked_user_id: user.linked_user_id ? String(user.linked_user_id) : undefined,
      linked_username: user.linked_username,
      is_active: user.is_active !== undefined ? user.is_active : true,
      created_at: now,
      updated_at: now
    }
    users.push(saved)
  }

  await supabase
    .from('config')
    .upsert({ key: 'dashboard_staff_users', value: JSON.stringify(users) }, { onConflict: 'key' })

  return saved
}

export async function deleteDashboardUser(supabase: any, id: number): Promise<boolean> {
  await revokeUserSessions(supabase, id)

  try {
    const { error } = await supabase
      .from('dashboard_users')
      .delete()
      .eq('id', id)
    if (error && error.message && error.message.toLowerCase().includes('last active global owner')) {
      throw new Error(error.message)
    }
  } catch (err: any) {
    if (err?.message && err.message.toLowerCase().includes('last active global owner')) {
      throw err
    }
  }

  // Also clean config fallback if present
  try {
    const { data } = await supabase
      .from('config')
      .select('value')
      .eq('key', 'dashboard_staff_users')
      .single()
    if (data?.value) {
      const users: DashboardUser[] = JSON.parse(data.value)
      const filtered = users.filter(u => u.id !== id)
      await supabase
        .from('config')
        .upsert({ key: 'dashboard_staff_users', value: JSON.stringify(filtered) }, { onConflict: 'key' })
    }
  } catch (_) {}

  return true
}

// ------------------------------------
// Session Management
// ------------------------------------

export async function createSession(supabase: any, user: DashboardUser): Promise<string> {
  const token = generateSessionToken()
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() // 30 days
  const now = new Date().toISOString()

  let savedToTable = false
  try {
    const { error } = await supabase
      .from('dashboard_sessions')
      .insert({
        token,
        user_id: user.id,
        expires_at: expiresAt,
        created_at: now
      })
    if (!error) savedToTable = true
  } catch (_) {}

  // Only write to config fallback if dashboard_sessions table insert failed
  if (!savedToTable) {
    try {
      const { data } = await supabase.from('config').select('value').eq('key', 'dashboard_active_sessions').single()
      let sessions: DashboardSession[] = data?.value ? JSON.parse(data.value) : []
      const curTime = Date.now()
      sessions = sessions.filter(s => new Date(s.expires_at).getTime() > curTime)
      sessions.push({
        token,
        user_id: user.id,
        username: user.username,
        role: user.role,
        display_name: user.display_name || user.username,
        avatar_url: user.avatar_url,
        linked_client_type: user.linked_client_type,
        linked_user_id: user.linked_user_id,
        expires_at: expiresAt,
        created_at: now
      })
      await supabase.from('config').upsert({ key: 'dashboard_active_sessions', value: JSON.stringify(sessions) }, { onConflict: 'key' })
    } catch (_) {}
  }

  return token
}

export async function getSession(supabase: any, token: string): Promise<DashboardSession | null> {
  if (!token) return null

  // Try sessions table first
  try {
    const { data, error } = await supabase
      .from('dashboard_sessions')
      .select('*, dashboard_users(*)')
      .eq('token', token)
      .gt('expires_at', new Date().toISOString())
      .single()

    if (!error && data && data.dashboard_users) {
      const u = data.dashboard_users
      // Immediately reject sessions belonging to deactivated accounts
      if (u.is_active === false) {
        await revokeUserSessions(supabase, u.id)
        return null
      }
      return {
        token: data.token,
        user_id: u.id,
        username: u.username,
        role: u.role,
        display_name: u.display_name || u.username,
        avatar_url: u.avatar_url,
        linked_client_type: u.linked_client_type,
        linked_user_id: u.linked_user_id,
        expires_at: data.expires_at,
        created_at: data.created_at
      }
    }
  } catch (_) {}

  // Fallback to config table — still verify current user is active & refresh role
  try {
    const { data } = await supabase.from('config').select('value').eq('key', 'dashboard_active_sessions').single()
    if (data?.value) {
      const sessions: DashboardSession[] = JSON.parse(data.value)
      const found = sessions.find(s => constantTimeEqual(s.token, token) && new Date(s.expires_at).getTime() > Date.now())
      if (found) {
        const users = await getDashboardUsers(supabase)
        const current = users.find(u => u.id === found.user_id)
        if (!current || current.is_active === false) {
          await revokeUserSessions(supabase, found.user_id)
          return null
        }
        return {
          ...found,
          role: current.role,
          display_name: current.display_name || current.username,
          avatar_url: current.avatar_url,
          linked_client_type: current.linked_client_type,
          linked_user_id: current.linked_user_id,
        }
      }
    }
  } catch (_) {}

  return null
}

export async function revokeSession(supabase: any, token: string): Promise<void> {
  try {
    await supabase.from('dashboard_sessions').delete().eq('token', token)
  } catch (_) {}

  try {
    const { data } = await supabase.from('config').select('value').eq('key', 'dashboard_active_sessions').single()
    if (data?.value) {
      const sessions: DashboardSession[] = JSON.parse(data.value)
      const filtered = sessions.filter(s => s.token !== token)
      await supabase.from('config').upsert({ key: 'dashboard_active_sessions', value: JSON.stringify(filtered) }, { onConflict: 'key' })
    }
  } catch (_) {}
}

/**
 * Immediately revoke ALL active sessions for a staff user (e.g. on deactivation,
 * demotion, password change, deletion, or owner recovery).
 */
export async function revokeUserSessions(supabase: any, userId: number): Promise<void> {
  try {
    await supabase.from('dashboard_sessions').delete().eq('user_id', userId)
  } catch (_) {}

  try {
    const { data } = await supabase.from('config').select('value').eq('key', 'dashboard_active_sessions').single()
    if (data?.value) {
      const sessions: DashboardSession[] = JSON.parse(data.value)
      const filtered = sessions.filter(s => s.user_id !== userId)
      await supabase.from('config').upsert({ key: 'dashboard_active_sessions', value: JSON.stringify(filtered) }, { onConflict: 'key' })
    }
  } catch (_) {}
}

// ------------------------------------
// Commentum Role Synchronization
// ------------------------------------

export async function syncCommentumRole(
  supabase: any,
  role: string,
  provider: string | undefined | null,
  userId: string | undefined | null,
  isRemove = false
) {
  const normProvider = normalizeProvider(provider)
  const userIdStr = String(userId ?? '').trim()
  const identityKey = formatProviderIdentity(normProvider, userIdStr)
  if (!normProvider || !userIdStr || !identityKey) return

  // Never allow sync to strip or demote a protected global owner (e.g. anilist:7681631)
  if (isProtectedOwner(normProvider, userIdStr) && (isRemove || role !== 'owner')) {
    return
  }

  const roleMap: Record<string, string> = {
    owner: 'owner_users',
    app_owner: 'app_owner_users',
    super_admin: 'super_admin_users',
    admin: 'admin_users',
    moderator: 'moderator_users',
  }

  for (const [r, k] of Object.entries(roleMap)) {
    try {
      const { data } = await supabase.from('config').select('value').eq('key', k).single()
      let list: string[] = data?.value ? JSON.parse(data.value).map((x: any) => String(x)) : []
      const contains = list.some((entry) => parseProviderIdentity(entry)?.key === identityKey)

      if (r === role && !isRemove) {
        if (!contains) {
          list.push(identityKey)
          await supabase.from('config').upsert({ key: k, value: JSON.stringify(list) }, { onConflict: 'key' })
        }
      } else if (contains) {
        // Never remove a protected global owner from owner_users
        if (k === 'owner_users' && isProtectedOwner(normProvider, userIdStr)) {
          continue
        }
        list = list.filter((entry) => parseProviderIdentity(entry)?.key !== identityKey)
        await supabase.from('config').upsert({ key: k, value: JSON.stringify(list) }, { onConflict: 'key' })
      }
    } catch (_) {}
  }

  // Keep provider-scoped commentum_users and comments in sync as well
  const targetRole = isRemove ? 'user' : (roleMap[role] ? role : 'user')
  if (isProtectedOwner(normProvider, userIdStr) && targetRole !== 'owner') {
    return
  }

  const variants = providerDbVariants(normProvider)

  try {
    await supabase
      .from('commentum_users')
      .update({
        commentum_user_role: targetRole,
        updated_at: new Date().toISOString(),
      })
      .in('commentum_client_type', variants)
      .eq('commentum_user_id', userIdStr)
  } catch (_) {}

  try {
    await supabase
      .from('comments')
      .update({ user_role: targetRole })
      .in('client_type', variants)
      .eq('user_id', userIdStr)
  } catch (_) {}
}
