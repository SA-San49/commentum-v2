// Authentication and role-authority utilities for Commentum v2
import { verifyClientToken, VerifiedUser } from './clientAuth.ts'
import { getConfigs } from './configCache.ts'
import { HIKARU_PROTECTED_OWNER_IDS } from './hikaruConfig.ts'

export type CommentumRole = 'user' | 'moderator' | 'admin' | 'super_admin' | 'app_owner' | 'owner'

const ROLE_ORDER: readonly CommentumRole[] = [
  'user',
  'moderator',
  'admin',
  'super_admin',
  'app_owner',
  'owner',
]

export const STAFF_ROLES: readonly CommentumRole[] = [
  'moderator',
  'admin',
  'super_admin',
  'app_owner',
  'owner',
]

export function isProtectedOwnerId(userId: string | number | null | undefined): boolean {
  if (userId === null || userId === undefined) return false
  const idStr = String(userId).trim()
  return (HIKARU_PROTECTED_OWNER_IDS as readonly string[]).includes(idStr)
}

export function isGlobalOwner(role: string | null | undefined): boolean {
  return String(role || '').toLowerCase() === 'owner'
}

export function highestRole(a: string, b: string): CommentumRole {
  const normA = (String(a || 'user').toLowerCase()) as CommentumRole
  const normB = (String(b || 'user').toLowerCase()) as CommentumRole
  const idxA = ROLE_ORDER.indexOf(normA)
  const idxB = ROLE_ORDER.indexOf(normB)
  if (idxA === -1 && idxB === -1) return 'user'
  if (idxA === -1) return normB
  if (idxB === -1) return normA
  return idxA >= idxB ? normA : normB
}

// Check if user has admin/moderator role based on user_id only
export async function verifyAdminAccess(supabase: any, userId: string) {
  const userRole = await getUserRole(supabase, userId)
  if (!STAFF_ROLES.includes(userRole as CommentumRole)) {
    return { valid: false, reason: 'Insufficient permissions' }
  }

  return { valid: true, role: userRole }
}

/**
 * Verify client token AND check admin access in one call
 */
export async function verifyTokenAndAdminAccess(
  supabase: any,
  clientType: string,
  accessToken: string
): Promise<{
  valid: boolean;
  reason?: string;
  verifiedUser?: VerifiedUser;
  role?: string;
}> {
  const verifiedUser = await verifyClientToken(clientType, accessToken)
  if (!verifiedUser) {
    return { valid: false, reason: 'Invalid or expired access token' }
  }

  const adminAccess = await verifyAdminAccess(supabase, verifiedUser.provider_user_id)
  if (!adminAccess.valid) {
    return { valid: false, reason: adminAccess.reason }
  }

  return {
    valid: true,
    verifiedUser,
    role: adminAccess.role
  }
}

// Get user role: protected global owner check + commentum_users table + config lists.
// Evaluates highest valid role across sources so protected owners can never lose authority
// due to a stale single-platform row.
export async function getUserRole(supabase: any, userId: string): Promise<CommentumRole> {
  try {
    const userIdStr = String(userId).trim()
    if (!userIdStr) return 'user'

    if (isProtectedOwnerId(userIdStr)) {
      return 'owner'
    }

    let resolvedRole: CommentumRole = 'user'

    // 1. Table lookup: highest role across all client rows for this user.
    try {
      const { data: rows } = await supabase
        .from('commentum_users')
        .select('commentum_user_role')
        .eq('commentum_user_id', userIdStr)

      for (const r of (rows || [])) {
        const v = String(r?.commentum_user_role || 'user').toLowerCase()
        if ((ROLE_ORDER as readonly string[]).includes(v)) {
          resolvedRole = highestRole(resolvedRole, v)
        }
      }
      if (resolvedRole === 'owner') {
        return 'owner'
      }
    } catch {
      // Fall through to config on table errors.
    }

    // 2. Config lookup (dual-maintained role lists).
    const roles = await getConfigs(supabase, [
      'owner_users',
      'app_owner_users',
      'super_admin_users',
      'admin_users',
      'moderator_users',
    ])

    const listHas = (list: any): boolean => {
      if (!Array.isArray(list)) return false
      return list.some((entry: any) => String(entry) === userIdStr)
    }

    if (listHas(roles.owner_users)) return 'owner'
    if (listHas(roles.app_owner_users)) resolvedRole = highestRole(resolvedRole, 'app_owner')
    if (listHas(roles.super_admin_users)) resolvedRole = highestRole(resolvedRole, 'super_admin')
    if (listHas(roles.admin_users)) resolvedRole = highestRole(resolvedRole, 'admin')
    if (listHas(roles.moderator_users)) resolvedRole = highestRole(resolvedRole, 'moderator')

    return resolvedRole
  } catch (error) {
    console.error('Get user role error:', error)
    return 'user'
  }
}

/**
 * Resolve the effective role of a moderation/role-change target across all sources
 * (protected global owner IDs, commentum_users rows, and config lists).
 */
export async function resolveEffectiveTargetRole(
  supabase: any,
  targetUserId: string | number,
  rowRole?: string | null
): Promise<CommentumRole> {
  const idStr = String(targetUserId || '').trim()
  if (isProtectedOwnerId(idStr)) return 'owner'
  const globalRole = await getUserRole(supabase, idStr)
  return highestRole(rowRole || 'user', globalRole)
}

/**
 * Strict moderation authority check:
 * - Global `owner` can NEVER be banned, muted, warned, or moderated via ordinary moderation APIs.
 * - Global `owner` can moderate all non-owner roles (`app_owner`, `super_admin`, `admin`, `moderator`, `user`).
 * - `app_owner` (app-scoped admin) and `super_admin` can ONLY moderate `admin`, `moderator`, and `user`
 *   (they can NEVER moderate `owner`, `super_admin`, or `app_owner`).
 * - `admin` can ONLY moderate `moderator` and `user`.
 * - `moderator` can ONLY moderate `user`.
 */
export function canModerate(moderatorRole: string, targetRole: string): boolean {
  const actor = String(moderatorRole || 'user').toLowerCase()
  const target = String(targetRole || 'user').toLowerCase()

  // Global owners are immune to ordinary moderation actions
  if (target === 'owner') return false

  if (actor === 'owner') return true
  if (actor === 'app_owner' || actor === 'super_admin') {
    return target === 'user' || target === 'moderator' || target === 'admin'
  }
  if (actor === 'admin') {
    return target === 'user' || target === 'moderator'
  }
  if (actor === 'moderator') {
    return target === 'user'
  }
  return false
}

/**
 * Strict role-assignment check for role-change endpoints (users API / Discord /promote & /demote):
 * - Nobody can modify a global `owner`'s role via ordinary role-change endpoints.
 * - Nobody can self-promote or escalate to `owner` via ordinary role-change endpoints.
 * - Only global `owner` can assign `app_owner` or `super_admin`, or modify an existing `app_owner` or `super_admin`.
 * - `app_owner` and `super_admin` can ONLY assign `user`, `moderator`, or `admin` to targets with lower role.
 * - `admin` can ONLY assign `user` or `moderator` to targets with lower role.
 */
export function canAssignRole(
  actorRole: string,
  currentTargetRole: string,
  requestedRole: string,
  options?: { allowOwnerAssignmentByOwner?: boolean }
): { allowed: boolean; reason?: string } {
  const actor = String(actorRole || 'user').toLowerCase()
  const target = String(currentTargetRole || 'user').toLowerCase()
  const next = String(requestedRole || '').toLowerCase().trim()

  if (!(ROLE_ORDER as readonly string[]).includes(next)) {
    return { allowed: false, reason: 'Invalid target role' }
  }

  // Protected global owners cannot be demoted or altered via ordinary role APIs
  if (target === 'owner') {
    return { allowed: false, reason: 'Global owner role is protected and cannot be modified here' }
  }

  // Prevent escalation to global owner
  if (next === 'owner') {
    if (actor !== 'owner' || !options?.allowOwnerAssignmentByOwner) {
      return { allowed: false, reason: 'Cannot assign global owner role through this endpoint' }
    }
    return { allowed: true }
  }

  if (actor === 'owner') {
    return { allowed: true }
  }

  if (actor === 'app_owner' || actor === 'super_admin') {
    if (target === 'app_owner' || target === 'super_admin') {
      return { allowed: false, reason: 'Only the global owner can modify Super Admin or App Owner roles' }
    }
    if (next === 'app_owner' || next === 'super_admin') {
      return { allowed: false, reason: 'Only the global owner can assign Super Admin or App Owner roles' }
    }
    return { allowed: true }
  }

  if (actor === 'admin') {
    if (target !== 'user' && target !== 'moderator') {
      return { allowed: false, reason: 'Admins can only change roles of regular users and moderators' }
    }
    if (next !== 'user' && next !== 'moderator') {
      return { allowed: false, reason: 'Admins cannot assign admin, super_admin, app_owner, or owner roles' }
    }
    return { allowed: true }
  }

  return { allowed: false, reason: 'Only administrators can change user roles' }
}

/**
 * Best-effort audit logger for ownership, staff, role-change, and recovery events.
 */
export async function writeOwnershipAuditLog(
  supabase: any,
  entry: {
    event_type: string
    actor_id?: string | null
    actor_role?: string | null
    target_id?: string | null
    target_role?: string | null
    previous_role?: string | null
    new_role?: string | null
    reason?: string | null
    metadata?: Record<string, unknown>
  }
): Promise<void> {
  try {
    await supabase.from('ownership_audit_log').insert({
      event_type: entry.event_type,
      actor_id: entry.actor_id ? String(entry.actor_id) : null,
      actor_role: entry.actor_role || null,
      target_id: entry.target_id ? String(entry.target_id) : null,
      target_role: entry.target_role || null,
      previous_role: entry.previous_role || null,
      new_role: entry.new_role || null,
      reason: entry.reason || null,
      metadata: entry.metadata || {},
      created_at: new Date().toISOString(),
    })
  } catch (err) {
    // Do not block primary operation if audit table is unavailable during test/pre-migration
    console.warn('ownership_audit_log write skipped:', err)
  }
}

// Unmasked roles: return actual role in API responses
export function getDisplayRole(role: string): string {
  return role || 'user'
}

export function extractAuthToken(req: Request, body?: any): string | null {
  if (typeof body?.access_token === 'string' && body.access_token.trim()) {
    return body.access_token.trim()
  }
  if (typeof body?.token === 'string' && body.token.trim()) {
    return body.token.trim()
  }
  const authHeader = req.headers.get('authorization') || ''
  const match = authHeader.match(/^Bearer\s+(.+)$/i)
  if (match && match[1]?.trim()) {
    return match[1].trim()
  }
  return null
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

export function isAuthorizedSecretRequest(req: Request, secretValues: Array<string | undefined | null>, extraHeaders: string[] = []): boolean {
  const candidates: string[] = []
  const authHeader = req.headers.get('authorization') || ''
  const bearer = authHeader.match(/^Bearer\s+(.+)$/i)
  if (bearer && bearer[1]?.trim()) candidates.push(bearer[1].trim())
  for (const h of extraHeaders) {
    const val = req.headers.get(h)
    if (val && val.trim()) candidates.push(val.trim())
  }
  const validSecrets = secretValues.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
  for (const candidate of candidates) {
    for (const secret of validSecrets) {
      if (constantTimeEqual(candidate, secret.trim())) return true
    }
  }
  return false
}
