import {
  getUserRole,
  constantTimeEqual,
  extractAuthToken,
  isProtectedOwner,
  isSameProviderIdentity,
  normalizeProvider,
  writeOwnershipAuditLog,
} from '../shared/auth.ts'
import { verifyClientToken, VerifiedUser, normalizeClientType } from '../shared/clientAuth.ts'
import {
  HIKARU_APP_ID,
  HIKARU_ALLOWED_APP_IDS,
  isAllowedAppId,
  HIKARU_BOT_ID,
  HIKARU_BOT_NAME,
  HIKARU_BOT_AVATAR,
  HIKARU_INITIAL_OWNER,
} from '../shared/hikaruConfig.ts'
import { renderAnnouncementDashboard } from './dashboard.ts'
import {
  getDashboardUsers,
  getDashboardUserByUsername,
  saveDashboardUser,
  deleteDashboardUser,
  createSession,
  getSession,
  revokeSession,
  revokeUserSessions,
  hashPassword,
  verifyPassword,
  syncCommentumRole,
  DashboardUser,
  DashboardRole,
  ALLOWED_DASHBOARD_ROLES,
} from './staffAuth.ts'

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, authorization, x-admin-key, x-announcement-key, x-setup-key, x-recovery-key, x-session-token, x-client-type, x-access-token, apikey',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
}

export interface AnnouncementsDeps {
  supabase: any
  verifyClientToken?: (clientType: string, accessToken: string) => Promise<VerifiedUser | null>
  getEnv?: (key: string) => string | undefined
  sendDiscord?: (supabase: any, payload: any) => Promise<void>
  broadcastFcm?: (payload: any) => Promise<any>
}

function defaultGetEnv(key: string): string | undefined {
  try {
    // @ts-ignore: Deno runtime global in Supabase Edge Functions
    if (typeof Deno !== 'undefined' && Deno?.env?.get) {
      // @ts-ignore
      return Deno.env.get(key)
    }
  } catch (_) {}
  try {
    return (globalThis as any)?.process?.env?.[key]
  } catch (_) {}
  return undefined
}

function jsonResponse(data: any, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

function extractToken(req: Request): string | null {
  const authHeader = req.headers.get('authorization')
  if (authHeader) {
    const match = authHeader.match(/^Bearer\s+(.+)$/i)
    if (match && match[1]?.trim()) {
      return match[1].trim()
    }
  }
  const sessionHeader = req.headers.get('x-session-token')
  return sessionHeader && sessionHeader.trim() ? sessionHeader.trim() : null
}

function extractOAuthTokenFromGetRequest(req: Request): string | null {
  const explicitAccess = req.headers.get('x-access-token')
  if (explicitAccess && explicitAccess.trim()) return explicitAccess.trim()
  const authHeader = req.headers.get('authorization') || ''
  const match = authHeader.match(/^Bearer\s+(.+)$/i)
  if (match && match[1]?.trim()) return match[1].trim()
  return null
}

function isAnnouncementPublishedAndActive(announcement: any): boolean {
  if (!announcement || announcement.status !== 'published') return false
  if (announcement.expires_at && new Date(announcement.expires_at) <= new Date()) {
    return false
  }
  return true
}

/**
 * Verifies optional/required OAuth identity for personalized announcement read queries.
 * - Never trusts a client-supplied `user_id` without a verified OAuth token.
 * - Rejects mismatched `user_id` vs verified provider user ID with 403.
 */
async function resolveVerifiedReadUser(
  url: URL,
  req: Request,
  verifyTokenFn: (clientType: string, accessToken: string) => Promise<VerifiedUser | null>,
  requireAuth: boolean
): Promise<{ ok: true; userId: string | null } | { ok: false; response: Response }> {
  const suppliedUserId = (url.searchParams.get('user_id') || '').trim()
  const clientType = (url.searchParams.get('client_type') || req.headers.get('x-client-type') || '').trim()
  const oauthToken = extractOAuthTokenFromGetRequest(req)

  const requestingPersonalized = requireAuth || suppliedUserId.length > 0 || (clientType.length > 0 && !!oauthToken)
  if (!requestingPersonalized) {
    return { ok: true, userId: null }
  }

  if (!clientType || !oauthToken) {
    return {
      ok: false,
      response: jsonResponse(
        { error: 'OAuth authentication required: provide client_type and Authorization Bearer token' },
        401
      ),
    }
  }

  const verifiedUser = await verifyTokenFn(clientType, oauthToken)
  if (!verifiedUser) {
    return {
      ok: false,
      response: jsonResponse({ error: 'Invalid or expired access token' }, 401),
    }
  }

  if (suppliedUserId && suppliedUserId !== verifiedUser.provider_user_id) {
    return {
      ok: false,
      response: jsonResponse({ error: 'user_id does not match authenticated OAuth user' }, 403),
    }
  }

  return { ok: true, userId: verifiedUser.provider_user_id }
}

export async function handleAnnouncementsRequest(req: Request, deps: AnnouncementsDeps): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  const supabase = deps.supabase
  const verifyTokenFn = deps.verifyClientToken || verifyClientToken
  const getEnv = deps.getEnv || defaultGetEnv
  const sendDiscordFn = deps.sendDiscord || (async () => {})
  const broadcastFcmFn = deps.broadcastFcm || (async () => ({}))

  try {
    const url = new URL(req.url)
    const rawSegments = url.pathname.split('/').filter(Boolean)
    const annIdx = rawSegments.indexOf('announcements')
    const pathSegments = annIdx !== -1 ? rawSegments.slice(annIdx + 1) : rawSegments

    const method = req.method

    // 1. Web Dashboard route
    if (method === 'GET' && (pathSegments.includes('dashboard') || pathSegments.includes('admin') || url.searchParams.get('view') === 'dashboard')) {
      return new Response(renderAnnouncementDashboard(), {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        },
      })
    }

    // 2. Auth Routes
    if (pathSegments[0] === 'auth') {
      const authAction = pathSegments[1]
      if (method === 'GET' && authAction === 'status') {
        return await handleAuthStatus(supabase, req)
      }
      if (method === 'POST' && authAction === 'setup') {
        return await handleAuthSetup(supabase, req, verifyTokenFn, getEnv)
      }
      if (method === 'POST' && authAction === 'owner-recovery') {
        return await handleOwnerRecovery(supabase, req, verifyTokenFn, getEnv)
      }
      if (method === 'POST' && authAction === 'login') {
        return await handleAuthLogin(supabase, req)
      }
      if (method === 'POST' && authAction === 'logout') {
        return await handleAuthLogout(supabase, req)
      }
      if (method === 'GET' && authAction === 'me') {
        return await handleAuthMe(supabase, req)
      }
      if (method === 'POST' && authAction === 'change-password') {
        return await handleChangePassword(supabase, req)
      }
      if (method === 'PATCH' && authAction === 'profile') {
        return await handleUpdateProfile(supabase, req)
      }
      return jsonResponse({ error: 'Auth action not found' }, 404)
    }

    // 3. Staff Management Routes
    if (pathSegments[0] === 'staff') {
      const staffId = pathSegments[1] ? parseInt(pathSegments[1], 10) : null
      if (method === 'GET' && !staffId) {
        return await handleListStaff(supabase, req, verifyTokenFn, getEnv)
      }
      if (method === 'POST' && !staffId) {
        return await handleCreateStaff(supabase, req, verifyTokenFn, getEnv)
      }
      if (method === 'PATCH' && staffId) {
        return await handleUpdateStaff(supabase, staffId, req, verifyTokenFn, getEnv)
      }
      if (method === 'DELETE' && staffId) {
        return await handleDeleteStaff(supabase, staffId, req, verifyTokenFn, getEnv)
      }
      return jsonResponse({ error: 'Staff endpoint not found' }, 404)
    }

    // 4. Unread count route (requires OAuth)
    if (method === 'GET' && pathSegments[0] === 'unread-count') {
      return await handleGetUnreadCount(supabase, url, req, verifyTokenFn)
    }

    // 5. Announcements CRUD routes
    const announcementId = pathSegments[0] && /^\d+$/.test(pathSegments[0]) ? parseInt(pathSegments[0], 10) : null
    const action = pathSegments[1] // 'view', 'read', 'publish', 'archive', 'analytics'

    if (method === 'GET' && !announcementId) {
      return await handleListAnnouncements(supabase, url, req, verifyTokenFn, getEnv)
    }

    if (method === 'GET' && announcementId && !action) {
      return await handleGetAnnouncement(supabase, announcementId, url, req, verifyTokenFn, getEnv)
    }

    if (method === 'POST' && !announcementId) {
      return await handleCreateAnnouncement(supabase, req, verifyTokenFn, getEnv, sendDiscordFn, broadcastFcmFn)
    }

    if (method === 'POST' && announcementId && action === 'view') {
      return await handleMarkViewed(supabase, announcementId, req, verifyTokenFn)
    }

    if (method === 'POST' && announcementId && action === 'read') {
      return await handleMarkRead(supabase, announcementId, req, verifyTokenFn)
    }

    if (method === 'POST' && announcementId && action === 'publish') {
      return await handlePublishAnnouncement(supabase, announcementId, req, verifyTokenFn, getEnv, sendDiscordFn, broadcastFcmFn)
    }

    if (method === 'GET' && announcementId && action === 'analytics') {
      return await handleGetAnnouncementAnalytics(supabase, announcementId, req, verifyTokenFn, getEnv)
    }

    if (method === 'POST' && announcementId && action === 'archive') {
      return await handleArchiveAnnouncement(supabase, announcementId, req, verifyTokenFn, getEnv)
    }

    if (method === 'PATCH' && announcementId) {
      return await handleUpdateAnnouncement(supabase, announcementId, req, verifyTokenFn, getEnv)
    }

    if (method === 'DELETE' && announcementId) {
      return await handleDeleteAnnouncement(supabase, announcementId, req, verifyTokenFn, getEnv)
    }

    return jsonResponse({ error: 'Endpoint not found' }, 404)
  } catch (error) {
    console.error('Announcements API error:', error)
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

// ====================================
// AUTH & STAFF HANDLERS
// ====================================

async function handleAuthStatus(supabase: any, req: Request) {
  const users = await getDashboardUsers(supabase)
  const needsSetup = users.length === 0

  const token = extractToken(req)
  let session = null
  if (token) {
    session = await getSession(supabase, token)
  }

  return jsonResponse({
    needs_setup: needsSetup,
    authenticated: !!session,
    user: session ? {
      id: session.user_id,
      username: session.username,
      role: session.role,
      display_name: session.display_name,
      avatar_url: session.avatar_url,
      linked_client_type: session.linked_client_type,
      linked_user_id: session.linked_user_id
    } : null
  })
}

/**
 * Hardened Global Owner Setup endpoint.
 * Requires ALL of:
 *  1) Dedicated DASHBOARD_SETUP_SECRET configured on server (fails closed if unset; NEVER falls back to ADMIN_SECRET or SUPABASE_SERVICE_ROLE_KEY)
 *  2) Matching setup key supplied via body.setup_key or x-setup-key header
 *  3) Live-verified OAuth authentication proving ownership of the protected global owner identity (anilist:7681631)
 *  4) Derived owner identity strictly from the verified OAuth response (rejects spoofed/mismatched client-supplied linked IDs)
 */
async function handleAuthSetup(
  supabase: any,
  req: Request,
  verifyTokenFn: (clientType: string, accessToken: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined
) {
  const users = await getDashboardUsers(supabase)
  if (users.length > 0) {
    return jsonResponse({ error: 'Master account has already been initialized' }, 403)
  }

  const body = await req.json().catch(() => ({}))

  // Factor 1: Dedicated DASHBOARD_SETUP_SECRET only (fail closed if unset; no ADMIN_SECRET or service-role fallback)
  const dedicatedSetupSecret = getEnv('DASHBOARD_SETUP_SECRET')?.trim() || ''
  if (!dedicatedSetupSecret) {
    await writeOwnershipAuditLog(supabase, {
      event_type: 'owner_setup_denied',
      reason: 'DASHBOARD_SETUP_SECRET is not configured',
    })
    return jsonResponse({ error: 'Dashboard setup is disabled because DASHBOARD_SETUP_SECRET is not configured' }, 503)
  }

  const headerSetupKey = req.headers.get('x-setup-key')?.trim() || ''
  const bodySetupKey = typeof body.setup_key === 'string' ? body.setup_key.trim() : ''
  const suppliedSetupKey = bodySetupKey || headerSetupKey

  if (!suppliedSetupKey || !constantTimeEqual(suppliedSetupKey, dedicatedSetupSecret)) {
    await writeOwnershipAuditLog(supabase, {
      event_type: 'owner_setup_denied',
      reason: 'Invalid or missing dedicated setup secret',
    })
    return jsonResponse({ error: 'Valid DASHBOARD_SETUP_SECRET setup_key is required to initialize the Master Owner account' }, 401)
  }

  // Factor 2: Live-verified OAuth authentication (never trust client-supplied linked_user_id/provider)
  const clientType = String(body.client_type || req.headers.get('x-client-type') || '').trim()
  const oauthToken = extractAuthToken(req, body)
  if (!clientType || !oauthToken) {
    await writeOwnershipAuditLog(supabase, {
      event_type: 'owner_setup_denied',
      reason: 'Missing OAuth credentials for owner setup',
    })
    return jsonResponse({ error: 'Verified provider OAuth token (client_type and access_token or Authorization Bearer) is required for owner setup' }, 401)
  }

  const verifiedUser = await verifyTokenFn(clientType, oauthToken)
  if (!verifiedUser) {
    await writeOwnershipAuditLog(supabase, {
      event_type: 'owner_setup_denied',
      reason: 'Invalid or expired OAuth token during owner setup',
    })
    return jsonResponse({ error: 'Invalid or expired provider OAuth token' }, 401)
  }

  const verifiedProvider = normalizeProvider(verifiedUser.provider)
  const verifiedId = String(verifiedUser.provider_user_id || '').trim()

  // Reject any attempt to supply a mismatched client-side linked provider or user ID
  if (body.linked_client_type !== undefined && String(body.linked_client_type).trim() !== '') {
    if (normalizeProvider(body.linked_client_type) !== verifiedProvider) {
      await writeOwnershipAuditLog(supabase, {
        event_type: 'owner_setup_denied',
        actor_id: verifiedId,
        reason: 'Client-supplied linked_client_type did not match verified OAuth provider',
        metadata: { verified_provider: verifiedProvider },
      })
      return jsonResponse({ error: 'Supplied linked_client_type does not match verified OAuth provider' }, 403)
    }
  }
  if (body.linked_user_id !== undefined && String(body.linked_user_id).trim() !== '') {
    if (String(body.linked_user_id).trim() !== verifiedId) {
      await writeOwnershipAuditLog(supabase, {
        event_type: 'owner_setup_denied',
        actor_id: verifiedId,
        reason: 'Client-supplied linked_user_id did not match verified OAuth identity',
        metadata: { verified_provider: verifiedProvider },
      })
      return jsonResponse({ error: 'Supplied linked_user_id does not match verified OAuth identity' }, 403)
    }
  }

  // Strictly bind initial global owner setup to the protected owner identity (anilist:7681631)
  if (!isProtectedOwner(verifiedProvider, verifiedId)) {
    await writeOwnershipAuditLog(supabase, {
      event_type: 'owner_setup_denied',
      actor_id: verifiedId,
      reason: 'Verified OAuth identity is not the protected global owner',
      metadata: { verified_provider: verifiedProvider },
    })
    return jsonResponse({ error: 'Only the protected global owner identity (anilist:7681631) may initialize the Master Owner account' }, 403)
  }

  const {
    username = HIKARU_INITIAL_OWNER.username,
    password,
    display_name = HIKARU_INITIAL_OWNER.displayName,
  } = body

  if (!password || typeof password !== 'string' || password.length < 8) {
    return jsonResponse({ error: 'Password must be at least 8 characters' }, 400)
  }

  const { hash, salt } = await hashPassword(password)
  const masterUser = await saveDashboardUser(supabase, {
    username: String(username).trim() || HIKARU_INITIAL_OWNER.username,
    password_hash: hash,
    salt,
    role: 'owner',
    display_name: String(display_name).trim() || HIKARU_INITIAL_OWNER.displayName,
    linked_client_type: verifiedProvider,
    linked_user_id: verifiedId,
    linked_username: verifiedUser.username || HIKARU_INITIAL_OWNER.linkedProviderUsername,
    is_active: true
  })

  // Sync strictly provider-qualified global owner role in config and commentum_users
  await syncCommentumRole(supabase, 'owner', verifiedProvider, verifiedId)

  await writeOwnershipAuditLog(supabase, {
    event_type: 'owner_initialized',
    actor_id: `${verifiedProvider}:${verifiedId}`,
    actor_role: 'owner',
    target_id: String(masterUser.id),
    target_role: 'owner',
    new_role: 'owner',
    reason: 'Authenticated initial global owner setup',
    metadata: {
      username: masterUser.username,
      linked_client_type: masterUser.linked_client_type,
      linked_user_id: masterUser.linked_user_id,
      linked_username: masterUser.linked_username,
    }
  })

  const token = await createSession(supabase, masterUser)

  return jsonResponse({
    success: true,
    message: 'Master Owner account initialized successfully',
    token,
    user: {
      id: masterUser.id,
      username: masterUser.username,
      role: masterUser.role,
      display_name: masterUser.display_name,
      avatar_url: masterUser.avatar_url,
      linked_client_type: masterUser.linked_client_type,
      linked_user_id: masterUser.linked_user_id,
      linked_username: masterUser.linked_username,
    }
  }, 201)
}

/**
 * Authenticated, audited Global Owner Recovery endpoint.
 * Requires ALL of:
 *  1) Dedicated OWNER_RECOVERY_SECRET configured on server (fails closed if unset; NEVER falls back to ADMIN_SECRET or SUPABASE_SERVICE_ROLE_KEY)
 *  2) Matching recovery key supplied via body.recovery_key or x-recovery-key header (NEVER x-admin-key)
 *  3) Live-verified OAuth token proving ownership of the protected global owner identity (anilist:7681631)
 * Prevents unauthenticated resets, secret fallback abuse, and ownership transfer to unauthorized providers/IDs.
 */
async function handleOwnerRecovery(
  supabase: any,
  req: Request,
  verifyTokenFn: (clientType: string, accessToken: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined
) {
  const body = await req.json().catch(() => ({}))

  // Factor 1: Dedicated OWNER_RECOVERY_SECRET only (fail closed if unset; no ADMIN_SECRET or service-role fallback)
  const dedicatedRecoverySecret = getEnv('OWNER_RECOVERY_SECRET')?.trim() || ''
  if (!dedicatedRecoverySecret) {
    await writeOwnershipAuditLog(supabase, {
      event_type: 'owner_recovery_denied',
      reason: 'OWNER_RECOVERY_SECRET is not configured',
    })
    return jsonResponse({ error: 'Owner recovery is disabled because OWNER_RECOVERY_SECRET is not configured' }, 503)
  }

  const headerSecret = req.headers.get('x-recovery-key')?.trim() || ''
  const bodySecret = typeof body.recovery_key === 'string' ? body.recovery_key.trim() : ''
  const suppliedSecret = bodySecret || headerSecret

  if (!suppliedSecret || !constantTimeEqual(suppliedSecret, dedicatedRecoverySecret)) {
    await writeOwnershipAuditLog(supabase, {
      event_type: 'owner_recovery_denied',
      reason: 'Invalid or missing dedicated recovery secret',
    })
    return jsonResponse({ error: 'Valid OWNER_RECOVERY_SECRET recovery_key is required' }, 401)
  }

  // Factor 2: Live-verified OAuth provider identity
  const clientType = String(body.client_type || req.headers.get('x-client-type') || '').trim()
  const oauthToken = extractAuthToken(req, body)
  if (!clientType || !oauthToken) {
    return jsonResponse({ error: 'Verified provider OAuth token (client_type and access_token or Authorization Bearer) is required for owner recovery' }, 401)
  }

  const verifiedUser = await verifyTokenFn(clientType, oauthToken)
  if (!verifiedUser) {
    await writeOwnershipAuditLog(supabase, {
      event_type: 'owner_recovery_denied',
      reason: 'Invalid or expired OAuth token',
    })
    return jsonResponse({ error: 'Invalid or expired provider OAuth token' }, 401)
  }

  const verifiedId = String(verifiedUser.provider_user_id || '').trim()
  const verifiedProvider = normalizeProvider(verifiedUser.provider)

  // Reject any attempt to supply a mismatched client-side linked provider or user ID
  if (body.linked_client_type !== undefined && String(body.linked_client_type).trim() !== '') {
    if (normalizeProvider(body.linked_client_type) !== verifiedProvider) {
      await writeOwnershipAuditLog(supabase, {
        event_type: 'owner_recovery_denied',
        actor_id: verifiedId,
        reason: 'Client-supplied linked_client_type did not match verified OAuth provider',
        metadata: { verified_provider: verifiedProvider },
      })
      return jsonResponse({ error: 'Supplied linked_client_type does not match verified OAuth provider' }, 403)
    }
  }
  if (body.linked_user_id !== undefined && String(body.linked_user_id).trim() !== '') {
    if (String(body.linked_user_id).trim() !== verifiedId) {
      await writeOwnershipAuditLog(supabase, {
        event_type: 'owner_recovery_denied',
        actor_id: verifiedId,
        reason: 'Client-supplied linked_user_id did not match verified OAuth identity',
        metadata: { verified_provider: verifiedProvider },
      })
      return jsonResponse({ error: 'Supplied linked_user_id does not match verified OAuth identity' }, 403)
    }
  }

  // Strictly bind recovery to the protected global owner identity (anilist:7681631)
  if (!isProtectedOwner(verifiedProvider, verifiedId)) {
    await writeOwnershipAuditLog(supabase, {
      event_type: 'owner_recovery_denied',
      actor_id: verifiedId,
      reason: 'Verified OAuth identity is not the protected global owner',
      metadata: { provider: verifiedProvider },
    })
    return jsonResponse({ error: 'Verified OAuth identity is not authorized as the protected global owner' }, 403)
  }

  const users = await getDashboardUsers(supabase)
  const existingOwnerAccount = users.find((u) =>
    u.role === 'owner' &&
    isSameProviderIdentity(u.linked_client_type, u.linked_user_id, verifiedProvider, verifiedId)
  )

  const newPassword = body.new_password
  if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
    return jsonResponse({ error: 'new_password must be at least 8 characters' }, 400)
  }

  const { hash, salt } = await hashPassword(newPassword)
  let recoveredUser: DashboardUser

  if (existingOwnerAccount) {
    await revokeUserSessions(supabase, existingOwnerAccount.id)
    recoveredUser = await saveDashboardUser(supabase, {
      id: existingOwnerAccount.id,
      password_hash: hash,
      salt,
      role: 'owner',
      is_active: true,
      linked_client_type: verifiedProvider,
      linked_user_id: verifiedId,
      linked_username: verifiedUser.username,
    })
  } else {
    // Re-link or recreate the protected global owner account if missing/corrupted
    const sameUsernameAccount = users.find((u) => u.username.toLowerCase() === HIKARU_INITIAL_OWNER.username)
    if (sameUsernameAccount) {
      await revokeUserSessions(supabase, sameUsernameAccount.id)
      recoveredUser = await saveDashboardUser(supabase, {
        id: sameUsernameAccount.id,
        password_hash: hash,
        salt,
        role: 'owner',
        is_active: true,
        linked_client_type: verifiedProvider,
        linked_user_id: verifiedId,
        linked_username: verifiedUser.username,
      })
    } else {
      recoveredUser = await saveDashboardUser(supabase, {
        username: HIKARU_INITIAL_OWNER.username,
        password_hash: hash,
        salt,
        role: 'owner',
        display_name: HIKARU_INITIAL_OWNER.displayName,
        linked_client_type: verifiedProvider,
        linked_user_id: verifiedId,
        linked_username: verifiedUser.username,
        is_active: true,
      })
    }
  }

  await syncCommentumRole(supabase, 'owner', verifiedProvider, verifiedId)
  const freshToken = await createSession(supabase, recoveredUser)

  await writeOwnershipAuditLog(supabase, {
    event_type: 'owner_recovery_completed',
    actor_id: `${verifiedProvider}:${verifiedId}`,
    actor_role: 'owner',
    target_id: String(recoveredUser.id),
    target_role: 'owner',
    new_role: 'owner',
    reason: typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'Authenticated owner recovery',
    metadata: {
      provider: verifiedProvider,
      provider_username: verifiedUser.username,
      sessions_revoked: true,
    }
  })

  return jsonResponse({
    success: true,
    message: 'Global Owner account recovered successfully. Previous sessions have been revoked.',
    token: freshToken,
    user: {
      id: recoveredUser.id,
      username: recoveredUser.username,
      role: recoveredUser.role,
      display_name: recoveredUser.display_name,
      avatar_url: recoveredUser.avatar_url,
      linked_client_type: recoveredUser.linked_client_type,
      linked_user_id: recoveredUser.linked_user_id,
      linked_username: recoveredUser.linked_username,
    }
  })
}

async function handleAuthLogin(supabase: any, req: Request) {
  const body = await req.json().catch(() => ({}))
  const { username, password } = body

  if (!username || !password) {
    return jsonResponse({ error: 'Username and password are required' }, 400)
  }

  const user = await getDashboardUserByUsername(supabase, username)
  if (!user || !user.is_active) {
    return jsonResponse({ error: 'Invalid username or password' }, 401)
  }

  const matches = await verifyPassword(password, user.password_hash, user.salt)
  if (!matches) {
    return jsonResponse({ error: 'Invalid username or password' }, 401)
  }

  await saveDashboardUser(supabase, { id: user.id, last_login_at: new Date().toISOString() })

  const token = await createSession(supabase, user)

  return jsonResponse({
    success: true,
    token,
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      display_name: user.display_name || user.username,
      avatar_url: user.avatar_url,
      linked_client_type: user.linked_client_type,
      linked_user_id: user.linked_user_id
    }
  })
}

async function handleAuthLogout(supabase: any, req: Request) {
  const token = extractToken(req)
  if (token) {
    await revokeSession(supabase, token)
  }
  return jsonResponse({ success: true, message: 'Logged out successfully' })
}

async function handleAuthMe(supabase: any, req: Request) {
  const token = extractToken(req)
  if (!token) {
    return jsonResponse({ error: 'Not authenticated' }, 401)
  }
  const session = await getSession(supabase, token)
  if (!session) {
    return jsonResponse({ error: 'Invalid or expired session' }, 401)
  }
  const { token: _redactedToken, ...safeSession } = session
  return jsonResponse({ success: true, user: safeSession })
}

async function handleChangePassword(supabase: any, req: Request) {
  const token = extractToken(req)
  if (!token) {
    return jsonResponse({ error: 'Not authenticated' }, 401)
  }
  const session = await getSession(supabase, token)
  if (!session) {
    return jsonResponse({ error: 'Invalid or expired session' }, 401)
  }

  const body = await req.json().catch(() => ({}))
  const { current_password, new_password } = body

  if (!current_password || !new_password) {
    return jsonResponse({ error: 'Current password and new password are required' }, 400)
  }
  if (typeof new_password !== 'string' || new_password.length < 8) {
    return jsonResponse({ error: 'New password must be at least 8 characters' }, 400)
  }

  const users = await getDashboardUsers(supabase)
  const user = users.find(u => u.id === session.user_id)
  if (!user || user.is_active === false) {
    return jsonResponse({ error: 'User not found' }, 404)
  }

  const matches = await verifyPassword(current_password, user.password_hash, user.salt)
  if (!matches) {
    return jsonResponse({ error: 'Current password is incorrect' }, 401)
  }

  const { hash, salt } = await hashPassword(new_password)
  await saveDashboardUser(supabase, {
    id: user.id,
    password_hash: hash,
    salt
  })

  // Revoke existing sessions and issue a fresh session token so stolen tokens are invalidated
  await revokeUserSessions(supabase, user.id)
  const freshToken = await createSession(supabase, user)

  return jsonResponse({ success: true, message: 'Password changed successfully', token: freshToken })
}

async function handleUpdateProfile(supabase: any, req: Request) {
  const token = extractToken(req)
  if (!token) {
    return jsonResponse({ error: 'Not authenticated' }, 401)
  }
  const session = await getSession(supabase, token)
  if (!session) {
    return jsonResponse({ error: 'Invalid or expired session' }, 401)
  }

  const body = await req.json().catch(() => ({}))
  const { display_name, avatar_url } = body

  const updatePayload: Partial<DashboardUser> = { id: session.user_id }
  if (display_name !== undefined) updatePayload.display_name = String(display_name).trim()
  if (avatar_url !== undefined) updatePayload.avatar_url = String(avatar_url).trim()

  const updated = await saveDashboardUser(supabase, updatePayload)
  return jsonResponse({
    success: true,
    user: {
      id: updated.id,
      username: updated.username,
      display_name: updated.display_name,
      avatar_url: updated.avatar_url,
      role: updated.role,
    }
  })
}

async function handleListStaff(
  supabase: any,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined
) {
  const adminCheck = await verifyAdmin(supabase, req, verifyTokenFn, getEnv)
  if (!adminCheck.valid || (adminCheck.role !== 'owner' && adminCheck.role !== 'super_admin')) {
    return jsonResponse({ error: 'Super Admin or Owner permissions required' }, 403)
  }

  const users = await getDashboardUsers(supabase)
  const safeStaff = users.map(({ password_hash: _1, salt: _2, ...rest }) => rest)
  return jsonResponse({ success: true, staff: safeStaff })
}

async function handleCreateStaff(
  supabase: any,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined
) {
  const adminCheck = await verifyAdmin(supabase, req, verifyTokenFn, getEnv)
  if (!adminCheck.valid || (adminCheck.role !== 'owner' && adminCheck.role !== 'super_admin')) {
    return jsonResponse({ error: 'Super Admin or Owner permissions required' }, 403)
  }

  const body = await req.json().catch(() => ({}))
  const {
    username,
    password,
    role = 'moderator',
    display_name,
    avatar_url,
    linked_client_type,
    linked_user_id,
    linked_username
  } = body

  if (!username || !password) {
    return jsonResponse({ error: 'Username and password are required' }, 400)
  }

  if (typeof password !== 'string' || password.length < 8) {
    return jsonResponse({ error: 'Password must be at least 8 characters' }, 400)
  }

  const normalizedRole = String(role).toLowerCase().trim() as DashboardRole
  if (!(ALLOWED_DASHBOARD_ROLES as readonly string[]).includes(normalizedRole)) {
    return jsonResponse({ error: `Invalid role. Must be one of: ${ALLOWED_DASHBOARD_ROLES.join(', ')}` }, 400)
  }

  // Only global owner can assign owner, app_owner, or super_admin
  if ((normalizedRole === 'owner' || normalizedRole === 'app_owner' || normalizedRole === 'super_admin') && adminCheck.role !== 'owner') {
    return jsonResponse({ error: 'Only the Global Owner can assign Owner, App Owner, or Super Admin roles' }, 403)
  }

  const existing = await getDashboardUserByUsername(supabase, username)
  if (existing) {
    return jsonResponse({ error: 'Username is already taken' }, 400)
  }

  const normalizedLinkedProvider = linked_client_type ? normalizeProvider(linked_client_type) : ''
  const trimmedLinkedUserId = linked_user_id ? String(linked_user_id).trim() : ''
  if (trimmedLinkedUserId && !normalizedLinkedProvider) {
    return jsonResponse({ error: 'Valid linked_client_type (anilist, mal, or simkl) is required when linked_user_id is provided' }, 400)
  }

  const { hash, salt } = await hashPassword(password)
  const newUser = await saveDashboardUser(supabase, {
    username: String(username).trim(),
    password_hash: hash,
    salt,
    role: normalizedRole,
    display_name: (display_name || username).trim(),
    avatar_url: avatar_url || undefined,
    linked_client_type: normalizedLinkedProvider || undefined,
    linked_user_id: trimmedLinkedUserId || undefined,
    linked_username: linked_username ? String(linked_username).trim() : undefined,
    is_active: true
  })

  if (trimmedLinkedUserId && normalizedLinkedProvider) {
    await syncCommentumRole(supabase, normalizedRole, normalizedLinkedProvider, trimmedLinkedUserId)
  }

  await writeOwnershipAuditLog(supabase, {
    event_type: 'staff_created',
    actor_id: adminCheck.userId,
    actor_role: adminCheck.role,
    target_id: String(newUser.id),
    target_role: normalizedRole,
    new_role: normalizedRole,
    metadata: { username: newUser.username, linked_user_id: newUser.linked_user_id || null },
  })

  const { password_hash: _1, salt: _2, ...safeUser } = newUser
  return jsonResponse({ success: true, staff: safeUser }, 201)
}

async function handleUpdateStaff(
  supabase: any,
  staffId: number,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined
) {
  const adminCheck = await verifyAdmin(supabase, req, verifyTokenFn, getEnv)
  if (!adminCheck.valid || (adminCheck.role !== 'owner' && adminCheck.role !== 'super_admin')) {
    return jsonResponse({ error: 'Super Admin or Owner permissions required' }, 403)
  }

  const users = await getDashboardUsers(supabase)
  const target = users.find(u => u.id === staffId)
  if (!target) {
    return jsonResponse({ error: 'Staff member not found' }, 404)
  }

  // Only global owner can modify owner, app_owner, or super_admin
  if ((target.role === 'owner' || target.role === 'app_owner' || target.role === 'super_admin') && adminCheck.role !== 'owner') {
    return jsonResponse({ error: 'Only the Global Owner can modify Owners, App Owners, or Super Admins' }, 403)
  }

  const body = await req.json().catch(() => ({}))
  const updatePayload: Partial<DashboardUser> = { id: staffId }

  if (body.display_name !== undefined) updatePayload.display_name = body.display_name
  if (body.avatar_url !== undefined) updatePayload.avatar_url = body.avatar_url
  if (body.linked_client_type !== undefined) {
    const nextProvider = body.linked_client_type ? normalizeProvider(body.linked_client_type) : ''
    if (body.linked_client_type && !nextProvider) {
      return jsonResponse({ error: 'Invalid linked_client_type (must be anilist, mal, or simkl)' }, 400)
    }
    if (target.role === 'owner' && isProtectedOwner(target.linked_client_type, target.linked_user_id) && nextProvider !== normalizeProvider(target.linked_client_type)) {
      return jsonResponse({ error: 'Cannot change or unlink a protected Global Owner provider' }, 403)
    }
    updatePayload.linked_client_type = nextProvider || undefined
  }
  if (body.linked_username !== undefined) updatePayload.linked_username = body.linked_username

  let shouldRevokeSessions = false

  if (body.is_active !== undefined) {
    if (body.is_active === false && target.role === 'owner') {
      const activeOwners = users.filter(u => u.role === 'owner' && u.is_active !== false)
      if (activeOwners.length <= 1) {
        return jsonResponse({ error: 'Cannot deactivate the last active Global Owner' }, 400)
      }
    }
    updatePayload.is_active = Boolean(body.is_active)
    if (body.is_active === false) {
      shouldRevokeSessions = true
    }
  }

  if (body.password) {
    if (typeof body.password !== 'string' || body.password.length < 8) {
      return jsonResponse({ error: 'Password must be at least 8 characters' }, 400)
    }
    const { hash, salt } = await hashPassword(body.password)
    updatePayload.password_hash = hash
    updatePayload.salt = salt
    shouldRevokeSessions = true
  }

  // Handle role change and strict escalation/last-owner checks
  if (body.role !== undefined && body.role !== target.role) {
    const nextRole = String(body.role).toLowerCase().trim() as DashboardRole
    if (!(ALLOWED_DASHBOARD_ROLES as readonly string[]).includes(nextRole)) {
      return jsonResponse({ error: `Invalid role. Must be one of: ${ALLOWED_DASHBOARD_ROLES.join(', ')}` }, 400)
    }

    if ((nextRole === 'owner' || nextRole === 'app_owner' || nextRole === 'super_admin') && adminCheck.role !== 'owner') {
      return jsonResponse({ error: 'Only the Global Owner can assign Owner, App Owner, or Super Admin roles' }, 403)
    }

    if (target.role === 'owner' && nextRole !== 'owner') {
      const activeOwners = users.filter(u => u.role === 'owner' && u.is_active !== false)
      if (activeOwners.length <= 1) {
        return jsonResponse({ error: 'Cannot demote the last active Global Owner' }, 400)
      }
      if (isProtectedOwner(target.linked_client_type, target.linked_user_id)) {
        return jsonResponse({ error: 'Protected Global Owner account cannot be demoted through staff management' }, 403)
      }
    }

    updatePayload.role = nextRole
    shouldRevokeSessions = true
  }

  if (body.linked_user_id !== undefined) {
    const nextLinkedId = body.linked_user_id ? String(body.linked_user_id).trim() : undefined
    if (target.role === 'owner' && isProtectedOwner(target.linked_client_type, target.linked_user_id) && nextLinkedId !== target.linked_user_id) {
      return jsonResponse({ error: 'Cannot unlink or reassign a protected Global Owner provider ID' }, 403)
    }
    updatePayload.linked_user_id = nextLinkedId
  }

  const effectiveLinkedProvider = updatePayload.linked_client_type !== undefined ? updatePayload.linked_client_type : target.linked_client_type
  const effectiveLinkedId = updatePayload.linked_user_id !== undefined ? updatePayload.linked_user_id : target.linked_user_id
  if (effectiveLinkedId && !normalizeProvider(effectiveLinkedProvider)) {
    return jsonResponse({ error: 'Valid linked_client_type (anilist, mal, or simkl) is required when linked_user_id is set' }, 400)
  }

  const updated = await saveDashboardUser(supabase, updatePayload)

  // Immediately revoke sessions on deactivation, demotion, role change, or password reset
  if (shouldRevokeSessions) {
    await revokeUserSessions(supabase, staffId)
  }

  // Keep provider-scoped Commentum role synchronized
  const effectiveRole = updatePayload.role || target.role
  const prevProvider = normalizeProvider(target.linked_client_type)
  const nextProvider = normalizeProvider(effectiveLinkedProvider)
  const prevId = target.linked_user_id ? String(target.linked_user_id).trim() : ''
  const nextId = effectiveLinkedId ? String(effectiveLinkedId).trim() : ''
  const identityChanged = Boolean(prevId && prevProvider && (prevId !== nextId || prevProvider !== nextProvider))

  // If staff member's linked provider identity was removed or reassigned, revoke old Commentum role
  if (identityChanged && !isProtectedOwner(prevProvider, prevId)) {
    await syncCommentumRole(supabase, target.role, prevProvider!, prevId, true)
  }

  if (updatePayload.is_active === false && effectiveLinkedId && effectiveLinkedProvider) {
    await syncCommentumRole(supabase, effectiveRole, effectiveLinkedProvider, String(effectiveLinkedId), true)
  } else if (effectiveLinkedId && effectiveLinkedProvider && (updatePayload.role !== undefined || updatePayload.linked_user_id !== undefined || updatePayload.linked_client_type !== undefined || updatePayload.is_active === true)) {
    await syncCommentumRole(supabase, effectiveRole, effectiveLinkedProvider, String(effectiveLinkedId))
  }

  await writeOwnershipAuditLog(supabase, {
    event_type: 'staff_updated',
    actor_id: adminCheck.userId,
    actor_role: adminCheck.role,
    target_id: String(staffId),
    target_role: effectiveRole,
    previous_role: target.role,
    new_role: effectiveRole,
    metadata: {
      is_active: updated.is_active,
      sessions_revoked: shouldRevokeSessions,
    }
  })

  const { password_hash: _1, salt: _2, ...safeUser } = updated
  return jsonResponse({ success: true, staff: safeUser })
}

async function handleDeleteStaff(
  supabase: any,
  staffId: number,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined
) {
  const adminCheck = await verifyAdmin(supabase, req, verifyTokenFn, getEnv)
  if (!adminCheck.valid || adminCheck.role !== 'owner') {
    return jsonResponse({ error: 'Only the Global Owner can delete staff members' }, 403)
  }

  const users = await getDashboardUsers(supabase)
  const target = users.find(u => u.id === staffId)
  if (!target) {
    return jsonResponse({ error: 'Staff member not found' }, 404)
  }

  if (target.role === 'owner') {
    const activeOwnerCount = users.filter(u => u.role === 'owner' && u.is_active !== false).length
    if (activeOwnerCount <= 1 || isProtectedOwner(target.linked_client_type, target.linked_user_id)) {
      return jsonResponse({ error: 'Cannot delete the protected or last active Global Owner' }, 400)
    }
  }

  // Immediately revoke all active sessions for deleted staff member
  await revokeUserSessions(supabase, staffId)

  if (target.linked_user_id && target.linked_client_type) {
    await syncCommentumRole(supabase, target.role, target.linked_client_type, target.linked_user_id, true)
  }

  await deleteDashboardUser(supabase, staffId)

  await writeOwnershipAuditLog(supabase, {
    event_type: 'staff_deleted',
    actor_id: adminCheck.userId,
    actor_role: adminCheck.role,
    target_id: String(staffId),
    previous_role: target.role,
    metadata: { username: target.username },
  })

  return jsonResponse({ success: true, message: 'Staff member removed successfully' })
}

// ====================================
// ADMIN VERIFICATION
// ====================================

async function verifyAdmin(
  supabase: any,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined
) {
  // 1. Session Token (from Authorization header or x-session-token)
  const token = extractToken(req)
  if (token) {
    const session = await getSession(supabase, token)
    if (session) {
      return {
        valid: true,
        userId: session.linked_user_id || `staff_${session.user_id}`,
        role: session.role,
        username: session.display_name || session.username,
        avatarUrl: session.avatar_url,
        staffUserId: session.user_id
      }
    }
  }

  // 2. Dedicated Release Bot / Announcement API Key or Direct Service Role Key
  const announcementKeyHeader = req.headers.get('x-announcement-key') || req.headers.get('x-admin-key')
  const dedicatedApiKey = getEnv('ANNOUNCEMENT_API_KEY')
  const customAdminSecret = getEnv('ADMIN_SECRET')

  // Security: Never accept service-role keys as an end-user or dashboard credential,
  // and never grant 'owner' / 'super_admin' role from shared API keys.
  // Dedicated server-to-server keys (ANNOUNCEMENT_API_KEY / ADMIN_SECRET) are strictly scoped
  // to 'admin' for automated announcement management and cannot access staff/owner controls.
  const botAvatar = HIKARU_BOT_AVATAR || undefined
  const isValidAnnouncementKey = (k: string | null | undefined) =>
    !!k && (
      (dedicatedApiKey && constantTimeEqual(k, dedicatedApiKey)) ||
      (customAdminSecret && constantTimeEqual(k, customAdminSecret))
    )
  if (isValidAnnouncementKey(announcementKeyHeader)) {
    return {
      valid: true,
      userId: HIKARU_BOT_ID,
      role: 'admin',
      username: HIKARU_BOT_NAME,
      avatarUrl: botAvatar
    }
  }

  const body = await req.clone().json().catch(() => ({}))
  const { client_type, access_token, admin_key, announcement_key, session_token } = body
  const incomingKey = announcement_key || admin_key
  if (isValidAnnouncementKey(incomingKey)) {
    return {
      valid: true,
      userId: HIKARU_BOT_ID,
      role: 'admin',
      username: HIKARU_BOT_NAME,
      avatarUrl: botAvatar
    }
  }

  if (session_token) {
    const session = await getSession(supabase, session_token)
    if (session) {
      return {
        valid: true,
        userId: session.linked_user_id || `staff_${session.user_id}`,
        role: session.role,
        username: session.display_name || session.username,
        avatarUrl: session.avatar_url,
        staffUserId: session.user_id
      }
    }
  }

  // 3. Client token verification (OAuth from AniList/MAL/Simkl)
  const oauthClientType = client_type || req.headers.get('x-client-type')
  const oauthToken = access_token || (oauthClientType ? extractOAuthTokenFromGetRequest(req) : null)
  if (oauthClientType && oauthToken) {
    const verifiedUser = await verifyTokenFn(oauthClientType, oauthToken)
    if (!verifiedUser) {
      return { valid: false, error: 'Invalid or expired client token' }
    }

    const userId = verifiedUser.provider_user_id
    const role = await getUserRole(supabase, verifiedUser.provider, userId)
    if (!['owner', 'app_owner', 'super_admin', 'admin', 'moderator'].includes(role)) {
      return { valid: false, error: 'Admin or Staff access required' }
    }
    return { valid: true, userId, role, username: verifiedUser.username }
  }

  return { valid: false, error: 'Authentication required. Please log in.' }
}

// ====================================
// PUBLIC & AUTHENTICATED CLIENT ENDPOINTS
// ====================================

async function handleListAnnouncements(
  supabase: any,
  url: URL,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined
) {
  const appId = url.searchParams.get('app_id') || HIKARU_APP_ID
  const status = url.searchParams.get('status') || 'published'
  const category = url.searchParams.get('category')
  const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1)
  const limit = Math.min(Math.max(1, parseInt(url.searchParams.get('limit') || '30', 10) || 30), 50)
  const includeRead = url.searchParams.get('include_read') === 'true'

  if (!isAllowedAppId(appId)) {
    return jsonResponse({ error: `Invalid app_id. Must be one of: ${HIKARU_ALLOWED_APP_IDS.join(', ')}` }, 400)
  }

  if (status !== 'published') {
    const adminCheck = await verifyAdmin(supabase, req, verifyTokenFn, getEnv)
    if (!adminCheck.valid) {
      return jsonResponse({ error: 'Admin authentication required to view non-published announcements' }, 401)
    }
  }

  // Never trust client-supplied user_id without OAuth verification
  const readIdentity = await resolveVerifiedReadUser(url, req, verifyTokenFn, false)
  if (!readIdentity.ok) {
    return readIdentity.response
  }
  const verifiedUserId = readIdentity.userId

  // Build query
  let query = supabase
    .from('announcements')
    .select('id, title, short_description, category, pinned, featured, priority, published_at, author_name, view_count, expires_at', { count: 'exact' })
    .eq('app_id', appId)

  if (status !== 'all') {
    query = query
      .eq('status', status)
      .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
  }

  if (category) {
    query = query.eq('category', category)
  }

  const offset = (page - 1) * limit
  query = query
    .order('pinned', { ascending: false })
    .order('priority', { ascending: false })
    .order('published_at', { ascending: false })
    .range(offset, offset + limit - 1)

  const { data: announcements, error, count } = await query
  if (error) throw error

  let announcementsWithReadStatus = announcements || []
  let unreadCount = 0

  if (verifiedUserId) {
    if (announcements && announcements.length > 0) {
      const announcementIds = announcements.map((a: any) => a.id)

      const { data: reads } = await supabase
        .from('announcement_reads')
        .select('announcement_id')
        .eq('user_id', verifiedUserId)
        .eq('app_id', appId)
        .in('announcement_id', announcementIds)

      const readIds = new Set((reads || []).map((r: any) => r.announcement_id))

      announcementsWithReadStatus = announcements.map((a: any) => ({
        ...a,
        is_read: readIds.has(a.id)
      }))

      if (!includeRead) {
        announcementsWithReadStatus = announcementsWithReadStatus.filter((a: any) => !a.is_read)
      }
    }

    const { data: activePublished } = await supabase
      .from('announcements')
      .select('id')
      .eq('app_id', appId)
      .eq('status', 'published')
      .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)

    const activeIds = (activePublished || []).map((a: any) => a.id)
    if (activeIds.length > 0) {
      const { data: activeReads } = await supabase
        .from('announcement_reads')
        .select('announcement_id')
        .eq('user_id', verifiedUserId)
        .eq('app_id', appId)
        .in('announcement_id', activeIds)

      const readActiveCount = new Set((activeReads || []).map((r: any) => r.announcement_id)).size
      unreadCount = Math.max(0, activeIds.length - readActiveCount)
    }
  }

  return jsonResponse({
    success: true,
    announcements: announcementsWithReadStatus,
    pagination: {
      page,
      limit,
      total: count,
      total_pages: Math.ceil((count || 0) / limit)
    },
    unread_count: Math.max(0, unreadCount)
  })
}

async function handleGetAnnouncement(
  supabase: any,
  announcementId: number,
  url: URL,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined
) {
  const appId = url.searchParams.get('app_id') || HIKARU_APP_ID
  if (!isAllowedAppId(appId)) {
    return jsonResponse({ error: `Invalid app_id. Must be one of: ${HIKARU_ALLOWED_APP_IDS.join(', ')}` }, 400)
  }

  // Enforce strict app_id isolation: query using BOTH announcement ID and app_id
  const { data: announcement, error } = await supabase
    .from('announcements')
    .select('*')
    .eq('id', announcementId)
    .eq('app_id', appId)
    .single()

  if (error || !announcement) {
    return jsonResponse({ error: 'Announcement not found' }, 404)
  }

  // Preserve staff-only access rules for unpublished or expired announcements
  if (!isAnnouncementPublishedAndActive(announcement)) {
    const adminCheck = await verifyAdmin(supabase, req, verifyTokenFn, getEnv)
    if (!adminCheck.valid) {
      return jsonResponse({ error: 'Announcement not found' }, 404)
    }
  }

  // Require OAuth verification before returning personalized read status
  const readIdentity = await resolveVerifiedReadUser(url, req, verifyTokenFn, false)
  if (!readIdentity.ok) {
    return readIdentity.response
  }
  const verifiedUserId = readIdentity.userId

  // Increment view count
  await supabase
    .from('announcements')
    .update({ view_count: (announcement.view_count || 0) + 1 })
    .eq('id', announcementId)
    .eq('app_id', appId)

  let isRead = false
  if (verifiedUserId) {
    const { data: readRecord } = await supabase
      .from('announcement_reads')
      .select('id')
      .eq('announcement_id', announcementId)
      .eq('user_id', verifiedUserId)
      .eq('app_id', appId)
      .single()

    isRead = !!readRecord
  }

  return jsonResponse({
    success: true,
    announcement: {
      ...announcement,
      view_count: (announcement.view_count || 0) + 1,
      is_read: isRead
    }
  })
}

async function handleMarkViewed(
  supabase: any,
  announcementId: number,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>
) {
  const body = await req.json().catch(() => ({}))
  const { user_id, client_type, app_id } = body

  if (!app_id) {
    return jsonResponse({ error: 'app_id is required' }, 400)
  }

  if (!isAllowedAppId(app_id)) {
    return jsonResponse({ error: `Invalid app_id. Must be one of: ${HIKARU_ALLOWED_APP_IDS.join(', ')}` }, 400)
  }

  let verifiedUserId: string | null = null
  const hasSuppliedUserId = user_id !== undefined && user_id !== null && String(user_id).trim() !== ''

  if (hasSuppliedUserId) {
    const authToken = extractAuthToken(req, body)
    if (!authToken || !client_type) {
      return jsonResponse({ error: 'client_type and access_token (or Authorization Bearer token) are required when user_id is supplied' }, 401)
    }
    const verifiedUser = await verifyTokenFn(client_type, authToken)
    if (!verifiedUser) {
      return jsonResponse({ error: 'Invalid or expired access token' }, 401)
    }
    if (String(user_id).trim() !== verifiedUser.provider_user_id) {
      return jsonResponse({ error: 'user_id does not match authenticated OAuth user' }, 403)
    }
    verifiedUserId = verifiedUser.provider_user_id
  }

  // Verify announcement belongs to supplied app_id and is published & non-expired
  const { data: announcement } = await supabase
    .from('announcements')
    .select('id, app_id, status, expires_at')
    .eq('id', announcementId)
    .eq('app_id', app_id)
    .single()

  if (!announcement || !isAnnouncementPublishedAndActive(announcement)) {
    return jsonResponse({ error: 'Announcement not found' }, 404)
  }

  await supabase
    .from('announcement_views')
    .insert({
      announcement_id: announcementId,
      user_id: verifiedUserId,
      app_id
    })

  return jsonResponse({ success: true, message: 'View tracked' })
}

async function handleMarkRead(
  supabase: any,
  announcementId: number,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>
) {
  const body = await req.json().catch(() => ({}))
  const { client_type, app_id = HIKARU_APP_ID } = body

  if (!isAllowedAppId(app_id)) {
    return jsonResponse({ error: `Invalid app_id. Must be one of: ${HIKARU_ALLOWED_APP_IDS.join(', ')}` }, 400)
  }

  const authToken = extractAuthToken(req, body)
  if (!authToken || !client_type) {
    return jsonResponse({ error: 'client_type and access_token (or Authorization Bearer token) are required to mark announcements read' }, 401)
  }

  const verifiedUser = await verifyTokenFn(client_type, authToken)
  if (!verifiedUser) {
    return jsonResponse({ error: 'Invalid or expired access token' }, 401)
  }

  if (body.user_id !== undefined && body.user_id !== null && String(body.user_id).trim() !== '' && String(body.user_id).trim() !== verifiedUser.provider_user_id) {
    return jsonResponse({ error: 'user_id does not match authenticated OAuth user' }, 403)
  }
  const user_id = verifiedUser.provider_user_id

  // Verify announcement belongs to supplied app_id and is published & non-expired
  const { data: announcement } = await supabase
    .from('announcements')
    .select('id, app_id, status, expires_at')
    .eq('id', announcementId)
    .eq('app_id', app_id)
    .single()

  if (!announcement || !isAnnouncementPublishedAndActive(announcement)) {
    return jsonResponse({ error: 'Announcement not found' }, 404)
  }

  await supabase
    .from('announcement_reads')
    .upsert({
      announcement_id: announcementId,
      user_id,
      app_id,
      read_at: new Date().toISOString()
    }, {
      onConflict: 'announcement_id,user_id,app_id'
    })

  return jsonResponse({ success: true, message: 'Marked as read' })
}

async function handleGetUnreadCount(
  supabase: any,
  url: URL,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>
) {
  const appId = url.searchParams.get('app_id')
  if (!appId) {
    return jsonResponse({ error: 'app_id is required' }, 400)
  }

  if (!isAllowedAppId(appId)) {
    return jsonResponse({ error: `Invalid app_id. Must be one of: ${HIKARU_ALLOWED_APP_IDS.join(', ')}` }, 400)
  }

  // Always require valid OAuth authentication & identity match
  const readIdentity = await resolveVerifiedReadUser(url, req, verifyTokenFn, true)
  if (!readIdentity.ok) {
    return readIdentity.response
  }
  const verifiedUserId = readIdentity.userId!

  const { data: activePublished } = await supabase
    .from('announcements')
    .select('id')
    .eq('app_id', appId)
    .eq('status', 'published')
    .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)

  const activeIds = (activePublished || []).map((a: any) => a.id)
  const totalPublished = activeIds.length

  let readCount = 0
  if (activeIds.length > 0) {
    const { data: reads } = await supabase
      .from('announcement_reads')
      .select('announcement_id')
      .eq('user_id', verifiedUserId)
      .eq('app_id', appId)
      .in('announcement_id', activeIds)

    readCount = new Set((reads || []).map((r: any) => r.announcement_id)).size
  }

  const unreadCount = Math.max(0, totalPublished - readCount)

  return jsonResponse({
    success: true,
    app_id: appId,
    total_published: totalPublished,
    read_count: readCount,
    unread_count: unreadCount
  })
}

// ====================================
// ANNOUNCEMENT CRUD (ADMIN / STAFF)
// ====================================

async function handleCreateAnnouncement(
  supabase: any,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined,
  sendDiscordFn: (supabase: any, payload: any) => Promise<void>,
  broadcastFcmFn: (payload: any) => Promise<any>
) {
  const adminCheck = await verifyAdmin(supabase, req, verifyTokenFn, getEnv)

  if (!adminCheck.valid) {
    return jsonResponse({ error: adminCheck.error }, 401)
  }

  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') {
    return jsonResponse({ error: 'Invalid JSON request body' }, 400)
  }
  const {
    app_id,
    title,
    short_description,
    full_content,
    category = 'general',
    priority = 0,
    pinned = false,
    featured = false,
    target_roles,
    target_platforms,
    expires_at,
    publish = false
  } = body

  if (!app_id || !title || !short_description || !full_content) {
    return jsonResponse({ error: 'app_id, title, short_description, and full_content are required' }, 400)
  }

  if (!isAllowedAppId(app_id)) {
    return jsonResponse({ error: `Invalid app_id. Must be one of: ${HIKARU_ALLOWED_APP_IDS.join(', ')}` }, 400)
  }

  if (title.length > 200) {
    return jsonResponse({ error: 'Title must be 200 characters or less' }, 400)
  }

  if (short_description.length > 500) {
    return jsonResponse({ error: 'Short description must be 500 characters or less' }, 400)
  }

  const canPublish = ['owner', 'app_owner', 'super_admin', 'admin'].includes(adminCheck.role!)
  const isPublishing = Boolean(publish) && canPublish

  const insertData: any = {
    app_id,
    title,
    short_description,
    full_content,
    category,
    priority,
    pinned,
    featured,
    target_roles: target_roles || null,
    target_platforms: target_platforms || null,
    expires_at: expires_at || null,
    author_id: adminCheck.userId,
    author_name: adminCheck.username || 'Staff',
    author_avatar: adminCheck.avatarUrl || null,
    status: isPublishing ? 'published' : 'draft',
    published_at: isPublishing ? new Date().toISOString() : null
  }

  const { data: announcement, error } = await supabase
    .from('announcements')
    .insert(insertData)
    .select()
    .single()

  if (error) throw error

  if (isPublishing) {
    await sendDiscordFn(supabase, {
      type: 'announcement_published' as any,
      comment: {
        id: announcement.id,
        content: full_content,
        client_type: app_id
      },
      moderator: {
        id: adminCheck.userId,
        username: announcement.author_name
      },
      reason: title
    })

    await sendAnnouncementFcmNotifications(supabase, announcement, broadcastFcmFn)
  }

  return jsonResponse({
    success: true,
    announcement,
    message: isPublishing ? 'Announcement published successfully' : 'Announcement created as draft'
  }, 201)
}

async function handleUpdateAnnouncement(
  supabase: any,
  announcementId: number,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined
) {
  const adminCheck = await verifyAdmin(supabase, req, verifyTokenFn, getEnv)

  if (!adminCheck.valid) {
    return jsonResponse({ error: adminCheck.error }, 401)
  }

  const { data: existing } = await supabase
    .from('announcements')
    .select('*')
    .eq('id', announcementId)
    .single()

  if (!existing) {
    return jsonResponse({ error: 'Announcement not found' }, 404)
  }

  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') {
    return jsonResponse({ error: 'Invalid JSON request body' }, 400)
  }
  const updateFields = [
    'title', 'short_description', 'full_content', 'category',
    'priority', 'pinned', 'featured', 'target_roles', 'target_platforms', 'expires_at'
  ]

  const updateData: any = { updated_at: new Date().toISOString() }

  updateFields.forEach(field => {
    if (body[field] !== undefined) {
      updateData[field] = body[field]
    }
  })

  if (body.title && body.title.length > 200) {
    return jsonResponse({ error: 'Title must be 200 characters or less' }, 400)
  }

  if (body.short_description && body.short_description.length > 500) {
    return jsonResponse({ error: 'Short description must be 500 characters or less' }, 400)
  }

  const { data: announcement, error } = await supabase
    .from('announcements')
    .update(updateData)
    .eq('id', announcementId)
    .select()
    .single()

  if (error) throw error

  return jsonResponse({ success: true, announcement })
}

async function handleDeleteAnnouncement(
  supabase: any,
  announcementId: number,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined
) {
  const adminCheck = await verifyAdmin(supabase, req, verifyTokenFn, getEnv)

  if (!adminCheck.valid) {
    return jsonResponse({ error: adminCheck.error }, 401)
  }

  if (adminCheck.role === 'moderator') {
    return jsonResponse({ error: 'Admin or Owner permission required to delete announcements' }, 403)
  }

  const { error } = await supabase
    .from('announcements')
    .delete()
    .eq('id', announcementId)

  if (error) throw error

  const { error: notifError } = await supabase
    .from('notifications')
    .delete()
    .eq('type', 'announcement_published')
    .eq('metadata->>announcement_id', String(announcementId))

  if (notifError) {
    console.error(`Failed to clean up notifications for announcement ${announcementId}:`, notifError)
  }

  return jsonResponse({ success: true, message: 'Announcement deleted' })
}

async function handlePublishAnnouncement(
  supabase: any,
  announcementId: number,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined,
  sendDiscordFn: (supabase: any, payload: any) => Promise<void>,
  broadcastFcmFn: (payload: any) => Promise<any>
) {
  const adminCheck = await verifyAdmin(supabase, req, verifyTokenFn, getEnv)

  if (!adminCheck.valid) {
    return jsonResponse({ error: adminCheck.error }, 401)
  }

  if (adminCheck.role === 'moderator') {
    return jsonResponse({ error: 'Admin or Owner permission required to publish' }, 403)
  }

  const { data: existing } = await supabase
    .from('announcements')
    .select('*')
    .eq('id', announcementId)
    .single()

  if (!existing) {
    return jsonResponse({ error: 'Announcement not found' }, 404)
  }

  if (existing.status === 'published') {
    return jsonResponse({ error: 'Announcement is already published' }, 400)
  }

  const { data: announcement, error } = await supabase
    .from('announcements')
    .update({
      status: 'published',
      published_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
    .eq('id', announcementId)
    .select()
    .single()

  if (error) throw error

  await sendDiscordFn(supabase, {
    type: 'announcement_published' as any,
    comment: {
      id: announcement.id,
      content: announcement.full_content,
      client_type: announcement.app_id
    },
    moderator: {
      id: adminCheck.userId,
      username: announcement.author_name
    },
    reason: announcement.title
  })

  await sendAnnouncementFcmNotifications(supabase, announcement, broadcastFcmFn)

  return jsonResponse({ success: true, announcement, message: 'Announcement published' })
}

async function handleArchiveAnnouncement(
  supabase: any,
  announcementId: number,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined
) {
  const adminCheck = await verifyAdmin(supabase, req, verifyTokenFn, getEnv)

  if (!adminCheck.valid) {
    return jsonResponse({ error: adminCheck.error }, 401)
  }

  if (adminCheck.role === 'moderator') {
    return jsonResponse({ error: 'Admin or Owner permission required to archive announcements' }, 403)
  }

  const { data: announcement, error } = await supabase
    .from('announcements')
    .update({
      status: 'archived',
      pinned: false,
      featured: false,
      updated_at: new Date().toISOString()
    })
    .eq('id', announcementId)
    .select()
    .single()

  if (error) {
    if (error.code === 'PGRST116') {
      return jsonResponse({ error: 'Announcement not found' }, 404)
    }
    throw error
  }

  return jsonResponse({ success: true, announcement, message: 'Announcement archived' })
}

async function handleGetAnnouncementAnalytics(
  supabase: any,
  announcementId: number,
  req: Request,
  verifyTokenFn: (c: string, t: string) => Promise<VerifiedUser | null>,
  getEnv: (k: string) => string | undefined
) {
  const adminCheck = await verifyAdmin(supabase, req, verifyTokenFn, getEnv)
  if (!adminCheck.valid) {
    return jsonResponse({ error: adminCheck.error }, 401)
  }

  const { data: announcement } = await supabase
    .from('announcements')
    .select('id, title, app_id, view_count, published_at')
    .eq('id', announcementId)
    .single()

  if (!announcement) {
    return jsonResponse({ error: 'Announcement not found' }, 404)
  }

  const { data: reads } = await supabase
    .from('announcement_reads')
    .select('user_id, app_id, read_at')
    .eq('announcement_id', announcementId)
    .order('read_at', { ascending: false })
    .limit(100)

  const readUserIds = (reads || []).map((r: any) => r.user_id)

  const userProfilesMap = new Map<string, any>()
  if (readUserIds.length > 0) {
    const { data: users } = await supabase
      .from('commentum_users')
      .select('commentum_user_id, commentum_username, commentum_user_avatar, commentum_client_type, commentum_user_role')
      .in('commentum_user_id', readUserIds)

    if (users) {
      for (const u of users) {
        userProfilesMap.set(u.commentum_user_id, {
          username: u.commentum_username,
          avatar: u.commentum_user_avatar,
          client_type: u.commentum_client_type,
          role: u.commentum_user_role,
        })
      }
    }
  }

  const readersList = (reads || []).map((r: any) => {
    const profile = userProfilesMap.get(r.user_id)
    return {
      user_id: r.user_id,
      username: profile?.username || `User ${r.user_id}`,
      avatar: profile?.avatar || null,
      client_type: profile?.client_type || r.app_id,
      role: profile?.role || 'user',
      read_at: r.read_at,
    }
  })

  const { data: notifs } = await supabase
    .from('notifications')
    .select('fcm_sent, fcm_delivered, fcm_error')
    .eq('type', 'announcement_published')
    .eq('metadata->>announcement_id', String(announcementId))

  const totalPushed = notifs ? notifs.length : 0
  const sentCount = notifs ? notifs.filter((n: any) => n.fcm_sent === true).length : 0
  const deliveredCount = notifs ? notifs.filter((n: any) => n.fcm_delivered === true).length : 0
  const failedCount = notifs ? notifs.filter((n: any) => n.fcm_error !== null).length : 0

  return jsonResponse({
    success: true,
    analytics: {
      announcement_id: announcementId,
      title: announcement.title,
      view_count: announcement.view_count || 0,
      total_reads: reads ? reads.length : 0,
      push_stats: {
        queued: totalPushed,
        sent: sentCount,
        delivered: deliveredCount,
        failed: failedCount,
      },
      readers: readersList,
    }
  })
}

// ====================================
// FCM PUSH NOTIFICATIONS
// ====================================

async function sendAnnouncementFcmNotifications(
  supabase: any,
  announcement: any,
  broadcastFcmFn: (payload: any) => Promise<any>
) {
  try {
    const targetRoles = announcement.target_roles
    const targetPlatforms = announcement.target_platforms

    const activeTokens: any[] = []
    for (let from = 0; ; from += 1000) {
      let query = supabase
        .from('fcm_tokens')
        .select('id, user_id, fcm_token, platform')
        .eq('is_active', true)
        .order('id', { ascending: true })
        .range(from, from + 999)
      if (targetPlatforms && targetPlatforms.length > 0) {
        query = query.in('platform', targetPlatforms)
      }
      const { data, error } = await query
      if (error) {
        console.error(`[FCM] token query failed (announcement ${announcement.id}):`, error)
        return
      }
      activeTokens.push(...(data || []))
      if (!data || data.length < 1000) break
    }

    if (activeTokens.length === 0) {
      console.log(`[FCM] No active tokens found (announcement ${announcement.id})`)
      return
    }

    let eligibleTokens = activeTokens
    if (targetRoles && targetRoles.length > 0) {
      const allIds = Array.from(new Set(activeTokens.map((t) => String(t.user_id))))
      const userRoleMap = new Map<string, string>()
      for (let i = 0; i < allIds.length; i += 100) {
        const { data: userRoles } = await supabase
          .from('commentum_users')
          .select('commentum_user_id, commentum_user_role')
          .in('commentum_user_id', allIds.slice(i, i + 100))
        for (const u of userRoles || []) {
          userRoleMap.set(String(u.commentum_user_id), u.commentum_user_role)
        }
      }
      eligibleTokens = activeTokens.filter((token) =>
        targetRoles.includes(userRoleMap.get(String(token.user_id)) || 'user')
      )
    }

    const seen = new Set<string>()
    const uniqueTokens = eligibleTokens.filter((t) => {
      if (!t.fcm_token || seen.has(t.fcm_token)) return false
      seen.add(t.fcm_token)
      return true
    })

    console.log(`[FCM] Broadcasting announcement ${announcement.id} to ${uniqueTokens.length} devices`)

    const job = broadcastFcmFn({
      announcement,
      tokens: uniqueTokens.map((t) => ({ user_id: String(t.user_id), fcm_token: t.fcm_token })),
    }).catch((err: any) => console.error('[FCM] broadcast crashed:', err))

    // @ts-ignore
    if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime.waitUntil) {
      // @ts-ignore
      EdgeRuntime.waitUntil(job)
    } else {
      await job
    }
  } catch (error) {
    console.error('Error broadcasting FCM announcement notifications:', error)
  }
}
