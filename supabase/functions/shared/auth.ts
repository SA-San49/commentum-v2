// Authentication and provider-aware role-authority utilities for Commentum v2
import { verifyClientToken, VerifiedUser } from './clientAuth.ts'
import { getConfigs } from './configCache.ts'
import { HIKARU_PROTECTED_OWNER_IDENTITIES } from './hikaruConfig.ts'

export type CommentumRole = 'user' | 'moderator' | 'admin' | 'super_admin' | 'app_owner' | 'owner'
export type SupportedProvider = 'anilist' | 'mal' | 'simkl'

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

/**
 * Normalize a provider/client_type into a canonical provider key.
 * Returns empty string for missing or unsupported providers (fail closed).
 */
export function normalizeProvider(provider: string | null | undefined): SupportedProvider | '' {
  const raw = String(provider ?? '').toLowerCase().trim()
  if (raw === 'anilist') return 'anilist'
  if (raw === 'mal' || raw === 'myanimelist') return 'mal'
  if (raw === 'simkl') return 'simkl'
  return ''
}

/**
 * Return the DB client_type values that correspond to a canonical provider
 * (handles historical 'mal' / 'myanimelist' alias without leaking across providers).
 */
export function providerDbVariants(provider: string | null | undefined): string[] {
  const norm = normalizeProvider(provider)
  if (norm === 'mal') return ['mal', 'myanimelist']
  if (norm === 'anilist') return ['anilist']
  if (norm === 'simkl') return ['simkl']
  return []
}

/**
 * Format a strictly provider-qualified identity string ("<provider>:<user_id>").
 * Returns null if provider is missing/unsupported or userId is blank.
 */
export function formatProviderIdentity(
  provider: string | null | undefined,
  userId: string | number | null | undefined
): string | null {
  const norm = normalizeProvider(provider)
  if (!norm) return null
  if (userId === null || userId === undefined) return null
  const idStr = String(userId).trim()
  if (!idStr) return null
  return `${norm}:${idStr}`
}

/**
 * Parse a provider-qualified identity string ("<provider>:<user_id>").
 * Bare numeric IDs or unsupported providers return null (never match).
 */
export function parseProviderIdentity(
  entry: unknown
): { provider: SupportedProvider; userId: string; key: string } | null {
  if (typeof entry !== 'string') return null
  const trimmed = entry.trim()
  const idx = trimmed.indexOf(':')
  if (idx <= 0 || idx === trimmed.length - 1) return null
  const rawProvider = trimmed.slice(0, idx)
  const rawUserId = trimmed.slice(idx + 1).trim()
  const norm = normalizeProvider(rawProvider)
  if (!norm || !rawUserId) return null
  return { provider: norm, userId: rawUserId, key: `${norm}:${rawUserId}` }
}

/**
 * Compare two (provider, userId) pairs using normalized canonical provider identities.
 */
export function isSameProviderIdentity(
  providerA: string | null | undefined,
  userIdA: string | number | null | undefined,
  providerB: string | null | undefined,
  userIdB: string | number | null | undefined
): boolean {
  const a = formatProviderIdentity(providerA, userIdA)
  const b = formatProviderIdentity(providerB, userIdB)
  return a !== null && a === b
}

/**
 * Check whether a (provider, userId) pair is a protected global owner.
 * Strictly requires BOTH the exact provider and user ID (e.g. anilist:7681631).
 */
export function isProtectedOwner(
  provider: string | null | undefined,
  userId: string | number | null | undefined
): boolean {
  const identity = formatProviderIdentity(provider, userId)
  if (!identity) return false
  return (HIKARU_PROTECTED_OWNER_IDENTITIES as readonly string[]).includes(identity)
}

/**
 * Check whether a serialized provider-qualified identity string (e.g. in config.owner_users)
 * represents a protected global owner.
 */
export function isProtectedOwnerIdentity(identity: string | null | undefined): boolean {
  const parsed = parseProviderIdentity(identity)
  if (!parsed) return false
  return (HIKARU_PROTECTED_OWNER_IDENTITIES as readonly string[]).includes(parsed.key)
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

// Check if (provider, userId) has staff/moderator access
export async function verifyAdminAccess(
  supabase: any,
  provider: string | null | undefined,
  userId: string | number | null | undefined
) {
  const userRole = await getUserRole(supabase, provider, userId)
  if (!STAFF_ROLES.includes(userRole as CommentumRole)) {
    return { valid: false, reason: 'Insufficient permissions' }
  }

  return { valid: true, role: userRole }
}

/**
 * Verify client token AND check provider-scoped admin access in one call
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

  const adminAccess = await verifyAdminAccess(
    supabase,
    verifiedUser.provider,
    verifiedUser.provider_user_id
  )
  if (!adminAccess.valid) {
    return { valid: false, reason: adminAccess.reason }
  }

  return {
    valid: true,
    verifiedUser,
    role: adminAccess.role
  }
}

/**
 * Provider-aware user role resolution:
 * 1. Fail closed to 'user' if provider or userId is missing/invalid.
 * 2. Protected global owner check strictly on (provider, userId) -> e.g. anilist:7681631.
 * 3. Provider-scoped commentum_users lookup (never reads rows from other providers).
 * 4. Provider-qualified config role-list lookup (strictly matches "provider:user_id" only;
 *    bare numeric IDs never match across providers).
 */
export async function getUserRole(
  supabase: any,
  provider: string | null | undefined,
  userId: string | number | null | undefined
): Promise<CommentumRole> {
  try {
    const normProvider = normalizeProvider(provider)
    const userIdStr = String(userId ?? '').trim()
    if (!normProvider || !userIdStr) return 'user'

    const identityKey = `${normProvider}:${userIdStr}`
    if (isProtectedOwner(normProvider, userIdStr)) {
      return 'owner'
    }

    let resolvedRole: CommentumRole = 'user'

    // 1. Provider-scoped table lookup in commentum_users
    try {
      const variants = providerDbVariants(normProvider)
      const { data: rows } = await supabase
        .from('commentum_users')
        .select('commentum_client_type, commentum_user_role')
        .in('commentum_client_type', variants)
        .eq('commentum_user_id', userIdStr)

      for (const r of (rows || [])) {
        // Defense in depth: verify row provider matches even if a mock client ignored .in()
        if (normalizeProvider(r?.commentum_client_type) !== normProvider) continue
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

    // 2. Provider-qualified config lookup (strictly matches "provider:user_id")
    const roles = await getConfigs(supabase, [
      'owner_users',
      'app_owner_users',
      'super_admin_users',
      'admin_users',
      'moderator_users',
    ])

    const listHasIdentity = (list: any): boolean => {
      if (!Array.isArray(list)) return false
      return list.some((entry: any) => {
        const parsed = parseProviderIdentity(entry)
        return parsed !== null && parsed.key === identityKey
      })
    }

    if (listHasIdentity(roles.owner_users)) return 'owner'
    if (listHasIdentity(roles.app_owner_users)) resolvedRole = highestRole(resolvedRole, 'app_owner')
    if (listHasIdentity(roles.super_admin_users)) resolvedRole = highestRole(resolvedRole, 'super_admin')
    if (listHasIdentity(roles.admin_users)) resolvedRole = highestRole(resolvedRole, 'admin')
    if (listHasIdentity(roles.moderator_users)) resolvedRole = highestRole(resolvedRole, 'moderator')

    return resolvedRole
  } catch (error) {
    console.error('Get user role error:', error)
    return 'user'
  }
}

/**
 * Resolve the effective role of a moderation/role-change target strictly for (provider, targetUserId)
 * across protected owner identities, provider-scoped commentum_users rows, and provider-qualified config lists.
 */
export async function resolveEffectiveTargetRole(
  supabase: any,
  provider: string | null | undefined,
  targetUserId: string | number | null | undefined,
  rowRole?: string | null
): Promise<CommentumRole> {
  if (isProtectedOwner(provider, targetUserId)) return 'owner'
  const globalRole = await getUserRole(supabase, provider, targetUserId)
  return highestRole(rowRole || 'user', globalRole)
}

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
    console.warn('ownership_audit_log write skipped:', err)
  }
}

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
