import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7/denonext/supabase-js.mjs'
import { getUserRole, verifyAdminAccess, extractAuthToken, isAuthorizedSecretRequest, isSameProviderIdentity, STAFF_ROLES } from '../shared/auth.ts'
import { sanitizePublicUserPointsData } from './privacy.ts'
import { verifyClientToken, normalizeClientType } from '../shared/clientAuth.ts'
import { resolveUserBadges } from '../shared/badges.ts'
import { getConfig, getConfigs } from '../shared/configCache.ts'
import { checkRateLimits, rateLimitedResponse } from '../shared/rateLimit.ts'
import { getActiveRestriction, restrictionResponse } from '../shared/restrictions.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-admin-key',
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const supabase: any = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    // Check if points system is enabled
    const { data: pointsConfig } = await supabase
      .from('config')
      .select('value')
      .eq('key', 'points_enabled')
      .single()

    if (pointsConfig && JSON.parse(pointsConfig.value) === false) {
      return new Response(
        JSON.stringify({ error: 'Points system is disabled' }),
        { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const body = await req.json()
    const { action, user_info, client_type, target_user_id, target_client_type, requester_user_id, requester_client_type, user_ids, page, limit } = body

    switch (action) {
      case 'get_user_points':
        return await handleGetUserPoints(supabase, req, body, { user_info, client_type, target_user_id, target_client_type, requester_user_id, requester_client_type })

      case 'get_leaderboard':
        return await handleGetLeaderboard(supabase, { client_type: target_client_type, page, limit })

      case 'get_points_config':
        return await handleGetPointsConfig(supabase)

      case 'get_batch_user_points':
        return await handleGetBatchUserPoints(supabase, { client_type, user_ids })

      case 'refresh_user': {
        const isInternal = isAuthorizedSecretRequest(req, [Deno.env.get('ADMIN_SECRET'), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')], ['x-admin-key'])
        if (!isInternal) {
          const authToken = extractAuthToken(req, body)
          const authClientType = client_type || target_client_type
          if (!authToken || !authClientType) {
            return new Response(
              JSON.stringify({ error: 'Authentication required for refresh_user' }),
              { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            )
          }
          const verifiedUser = await verifyClientToken(authClientType, authToken)
          if (!verifiedUser) {
            return new Response(
              JSON.stringify({ error: 'Invalid or expired access token' }),
              { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            )
          }
          const requestedTarget = target_user_id || user_info?.user_id
          const requestedTargetProvider = target_client_type || authClientType
          if (requestedTarget && !isSameProviderIdentity(requestedTargetProvider, requestedTarget, verifiedUser.provider, verifiedUser.provider_user_id)) {
            const adminCheck = await verifyAdminAccess(supabase, verifiedUser.provider, verifiedUser.provider_user_id)
            if (!adminCheck.valid) {
              return new Response(
                JSON.stringify({ error: 'Forbidden: cannot refresh another user without staff role' }),
                { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
              )
            }
          }
          const rlKeyUser = requestedTarget || verifiedUser.provider_user_id
          const rl = await checkRateLimits(supabase, [{ key: `refresh:user:${target_client_type || authClientType}:${rlKeyUser}`, limit: 6, windowSec: 60 }])
          if (!rl.allowed) return rateLimitedResponse(`Too many requests. Try again in ${rl.retryAfter}s.`, rl.retryAfter, corsHeaders)
          return await handleRefreshUser(supabase, {
            target_user_id: rlKeyUser,
            target_client_type: target_client_type || authClientType,
            client_type: authClientType
          })
        }
        return await handleRefreshUser(supabase, { target_user_id, target_client_type, client_type })
      }
      case 'refresh_all': {
        const isInternal = isAuthorizedSecretRequest(req, [Deno.env.get('ADMIN_SECRET'), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')], ['x-admin-key'])
        if (!isInternal) {
          const authToken = extractAuthToken(req, body)
          if (!authToken || !client_type) {
            return new Response(
              JSON.stringify({ error: 'Admin authentication required for refresh_all' }),
              { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            )
          }
          const verifiedUser = await verifyClientToken(client_type, authToken)
          if (!verifiedUser) {
            return new Response(
              JSON.stringify({ error: 'Invalid or expired access token' }),
              { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            )
          }
          const adminCheck = await verifyAdminAccess(supabase, verifiedUser.provider, verifiedUser.provider_user_id)
          if (!adminCheck.valid) {
            return new Response(
              JSON.stringify({ error: adminCheck.reason || 'Insufficient permissions' }),
              { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            )
          }
        }
        const rlAll = await checkRateLimits(supabase, [{ key: 'refresh:all', limit: 1, windowSec: 300 }])
        if (!rlAll.allowed) return rateLimitedResponse(`Too many requests. Try again in ${rlAll.retryAfter}s.`, rlAll.retryAfter, corsHeaders)
        return await handleRefreshAll(supabase, { client_type: target_client_type })
      }
      case 'claim_ad_points': {
        const authToken = extractAuthToken(req, body)
        const claimClientType = body.client_type || body.user_info?.client_type
        if (!authToken || !claimClientType) {
          return new Response(
            JSON.stringify({ success: false, error: 'Authentication required: provide client_type and access_token' }),
            { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        const verifiedClaimer = await verifyClientToken(claimClientType, authToken)
        if (!verifiedClaimer) {
          return new Response(
            JSON.stringify({ success: false, error: 'Invalid or expired access token' }),
            { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        const suppliedClaimer = body.user_id || body.user_info?.user_id
        if (suppliedClaimer && String(suppliedClaimer) !== verifiedClaimer.provider_user_id) {
          return new Response(
            JSON.stringify({ success: false, error: 'user_id does not match authenticated OAuth user' }),
            { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        const cfg = await getConfigs(supabase, ['rate_limit_points_claims_per_minute', 'rate_limit_points_claims_per_hour'])
        const rlClaim = await checkRateLimits(supabase, [
          { key: `claim:min:${claimClientType}:${verifiedClaimer.provider_user_id}`, limit: Number(cfg.rate_limit_points_claims_per_minute ?? 5), windowSec: 60 },
          { key: `claim:hr:${claimClientType}:${verifiedClaimer.provider_user_id}`, limit: Number(cfg.rate_limit_points_claims_per_hour ?? 30), windowSec: 3600 },
        ])
        if (!rlClaim.allowed) return rateLimitedResponse(`Too many requests. Try again in ${rlClaim.retryAfter}s.`, rlClaim.retryAfter, corsHeaders)
        const restriction = await getActiveRestriction(supabase, verifiedClaimer.provider_user_id, claimClientType)
        if (restriction) return restrictionResponse(restriction, corsHeaders)
        return await handleClaimAdPoints(supabase, {
          client_type: claimClientType,
          user_id: verifiedClaimer.provider_user_id,
          ad_id: body.ad_id || body.refer_id,
          points: body.points ?? body.amount ?? body.points_reward ?? body.reward_points,
          mode: body.mode ?? body.type
        })
      }

      default:
        return new Response(
          JSON.stringify({ error: 'Invalid action. Must be get_user_points, get_leaderboard, get_points_config, get_batch_user_points, refresh_user, refresh_all, or claim_ad_points' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
    }

  } catch (error) {
    console.error('Points API error:', error)
    return new Response(
      JSON.stringify({ error: 'Internal server error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})

interface BonusTag {
  text: string
  color: string
  label: string
}

function resolveBonusTag(role?: string, roleBonus?: number, isInfinite?: boolean): BonusTag | null {
  if (isInfinite || role === 'owner' || role === 'app_owner') {
    return {
      text: '∞',
      color: '#FFD700',
      label: role === 'app_owner' ? 'App Creator' : 'Commentum Owner'
    }
  }

  if (roleBonus && roleBonus > 0) {
    let color = '#5865F2'
    let label = 'Bonus'
    if (role === 'super_admin') {
      color = '#ED4245'
      label = 'SuperAdmin'
    } else if (role === 'admin') {
      color = '#E67E22'
      label = 'Admin'
    } else if (role === 'moderator') {
      color = '#5865F2'
      label = 'Mod'
    }

    return {
      text: `+${roleBonus}`,
      color,
      label
    }
  }

  return null
}

/**
 * get_user_points
 * 
 * Get points for a user. Two modes:
 * 1. Own points: pass user_info (no token needed)
 * 2. Other user's points: pass target_user_id + target_client_type (no token needed)
 * 
 * Privacy: Negative breakdown (warnings, mod_deletions, banned) is only shown if:
 * - The requester is viewing their own points (requester_user_id matches target)
 * - The requester is mod+ role
 * Otherwise, negative breakdown is stripped from the response.
 */
async function handleGetUserPoints(supabase: any, req: Request, body: any, params: any) {
  const { user_info, client_type, target_user_id, target_client_type, requester_client_type } = params

  let query_client_type: string
  let query_user_id: string

  // If target_user_id provided, look up that user
  if (target_user_id && target_client_type) {
    query_client_type = normalizeClientType(target_client_type)
    query_user_id = String(target_user_id)
  } else if (user_info?.user_id && client_type) {
    // Otherwise, look up the requesting user
    query_client_type = normalizeClientType(client_type)
    query_user_id = String(user_info.user_id)
  } else {
    return new Response(
      JSON.stringify({ error: 'Provide either (user_info + client_type) or (target_user_id + target_client_type)' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
  if (!query_client_type) {
    return new Response(
      JSON.stringify({ error: 'Unsupported client_type. Only anilist is supported.' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Call the SQL function
  const { data, error } = await supabase
    .rpc('get_user_points', {
      p_client_type: query_client_type,
      p_user_id: query_user_id
    })

  if (error) {
    console.error('get_user_points RPC error:', error)
    return new Response(
      JSON.stringify({ error: 'Failed to calculate points' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Security: Only reveal private penalty breakdown (warnings, mod deletions, ban penalties)
  // when the requester proves identity via a valid OAuth token as either self or staff.
  // Never trust client-supplied requester_user_id or user_info.user_id without verification.
  let canSeeFullBreakdown = false
  const authToken = extractAuthToken(req, body)
  const authClientType = requester_client_type || client_type || user_info?.client_type
  if (authToken && authClientType) {
    const verifiedRequester = await verifyClientToken(authClientType, authToken)
    if (verifiedRequester) {
      const normalizedAuthClient = normalizeClientType(authClientType)
      const isVerifiedSelf = isSameProviderIdentity(
        verifiedRequester.provider,
        verifiedRequester.provider_user_id,
        query_client_type,
        query_user_id
      )
      if (isVerifiedSelf) {
        canSeeFullBreakdown = true
      } else {
        const requesterRole = await getUserRole(supabase, verifiedRequester.provider, verifiedRequester.provider_user_id)
        canSeeFullBreakdown = STAFF_ROLES.includes(requesterRole as any)
      }
    }
  }

  // Strip all private moderation, penalty, spend, and manual adjustment fields unless verified self or staff
  const responseData = canSeeFullBreakdown ? { ...data } : sanitizePublicUserPointsData(data)

  const isOwnerType = responseData.role === 'owner' || responseData.role === 'app_owner' || responseData.is_infinite === true
  if (isOwnerType) {
    responseData.is_infinite = true
    responseData.display_points = '∞'
  }

  const bonusTag = resolveBonusTag(responseData.role, responseData.role_bonus, isOwnerType)

  const badges = resolveUserBadges({
    role: responseData.role,
    tier: responseData.tier,
    points: responseData.total_points ?? responseData.points
  })

  return new Response(
    JSON.stringify({
      success: true,
      data: {
        user_id: query_user_id,
        client_type: query_client_type,
        badges,
        bonus_tag: bonusTag,
        ...responseData
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

/**
 * get_leaderboard
 * 
 * Public endpoint — no auth needed.
 * Returns top users ranked by real points.
 */
async function handleGetLeaderboard(supabase: any, params: any) {
  const { client_type, page = 1, limit = 50 } = params
  if (client_type && !normalizeClientType(client_type)) {
    return new Response(
      JSON.stringify({ error: 'Unsupported client_type. Only anilist is supported.' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  const { data, error } = await supabase
    .rpc('get_points_leaderboard', {
      p_client_type: client_type ? normalizeClientType(client_type) : 'anilist',
      p_page: page,
      p_limit: limit
    })

  if (error) {
    console.error('get_points_leaderboard RPC error:', error)
    return new Response(
      JSON.stringify({ error: 'Failed to fetch leaderboard' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Global decorations kill-switch (Discord /config decorations_enabled).
  const _decoFlag = await getConfig(supabase, 'decorations_enabled')
  const decorationsEnabled = _decoFlag !== false && _decoFlag !== 'false'

  const enrichedLeaderboard = (data?.leaderboard || []).map((entry: any) => {
    const isInf = entry.is_infinite === true || entry.role === 'owner' || entry.role === 'app_owner'
    return {
      ...entry,
      // Global decorations kill-switch: strip frames for everyone when off.
      avatar_decoration: decorationsEnabled ? (entry.avatar_decoration ?? null) : null,
      is_infinite: isInf,
      display_points: isInf ? '∞' : String(entry.real_points ?? entry.points),
      bonus_tag: resolveBonusTag(entry.role, entry.role_bonus, isInf),
      badges: resolveUserBadges({
        role: entry.role,
        tier: entry.tier,
        points: entry.total_points ?? entry.points ?? entry.real_points
      })
    }
  })

  return new Response(
    JSON.stringify({
      success: true,
      ...data,
      leaderboard: enrichedLeaderboard,
      decorations_enabled: decorationsEnabled
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

/**
 * get_points_config
 * 
 * Public endpoint — no auth needed.
 * Returns tier definitions and point values (for client UI).
 */
async function handleGetPointsConfig(supabase: any) {
  const { data, error } = await supabase
    .rpc('get_points_config')

  if (error) {
    console.error('get_points_config RPC error:', error)
    return new Response(
      JSON.stringify({ error: 'Failed to fetch points config' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  return new Response(
    JSON.stringify({
      success: true,
      config: data
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

/**
 * get_batch_user_points
 * 
 * Get tier info for multiple users at once.
 * Used for embedding badges in comment lists.
 * Only returns public info (tier, username, avatar) — no breakdown.
 * 
 * Request:
 * {
 *   "action": "get_batch_user_points",
 *   "client_type": "anilist",
 *   "user_ids": ["12345", "67890", "11111"]
 * }
 */
async function handleGetBatchUserPoints(supabase: any, params: any) {
  const { client_type, user_ids } = params

  if (!client_type) {
    return new Response(
      JSON.stringify({ error: 'client_type is required' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
  const normBatchClient = normalizeClientType(client_type)
  if (!normBatchClient) {
    return new Response(
      JSON.stringify({ error: 'Unsupported client_type. Only anilist is supported.' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (!user_ids || !Array.isArray(user_ids) || user_ids.length === 0) {
    return new Response(
      JSON.stringify({ error: 'user_ids must be a non-empty array' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Cap at 100 users per request
  if (user_ids.length > 100) {
    return new Response(
      JSON.stringify({ error: 'Maximum 100 user_ids per request' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  const { data, error } = await supabase
    .rpc('get_batch_user_points', {
      p_client_type: normBatchClient,
      p_user_ids: user_ids
    })

  if (error) {
    console.error('get_batch_user_points RPC error:', error)
    return new Response(
      JSON.stringify({ error: 'Failed to fetch batch user points' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  return new Response(
    JSON.stringify({
      success: true,
      users: data
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

/**
 * refresh_user
 * Force recalculate and store points for a single user
 */
async function handleRefreshUser(supabase: any, params: any) {
  const { target_user_id, target_client_type, client_type } = params

  const queryClientType = target_client_type || client_type
  const queryUserId = target_user_id

  if (!queryUserId || !queryClientType) {
    return new Response(
      JSON.stringify({ error: 'target_user_id and client_type (or target_client_type) are required' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  const { error } = await supabase
    .rpc('refresh_user_points', {
      p_client_type: queryClientType,
      p_user_id: queryUserId
    })

  if (error) {
    console.error('refresh_user_points RPC error:', error)
    return new Response(
      JSON.stringify({ error: 'Failed to refresh user points' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  return new Response(
    JSON.stringify({ success: true, message: `Points refreshed for user ${queryUserId}` }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

/**
 * refresh_all
 * Recalculate and store points for all users (maintenance)
 */
async function handleRefreshAll(supabase: any, params: any) {
  const { client_type } = params

  const { data, error } = await supabase
    .rpc('refresh_all_user_points', {
      p_client_type: client_type || null
    })

  if (error) {
    console.error('refresh_all_user_points RPC error:', error)
    return new Response(
      JSON.stringify({ error: 'Failed to refresh all user points' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  return new Response(
    JSON.stringify({ success: true, refreshed_count: data }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

/**
 * claim_ad_points
 * Open action to reward points for watching an ad.
 * Validates ad_id (refer_id) to prevent duplicate claims across linked accounts.
 */
async function handleClaimAdPoints(supabase: any, params: any) {
  const { client_type, user_id, ad_id, points, mode } = params

  if (!client_type || !user_id) {
    return new Response(
      JSON.stringify({ success: false, error: 'client_type and user_id are required' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // ad_id is optional. Without it we generate a unique id, so there is NO duplicate
  // protection for that call (every request counts).
  const refId = typeof ad_id === 'string' && ad_id.trim() !== '' ? ad_id.trim() : crypto.randomUUID()

  const normMode = String(mode ?? 'add').toLowerCase()
  const isDeduct = ['deduct', 'spend', 'decrease', 'remove'].includes(normMode)
  const isAdd = ['add', 'earn', 'increase'].includes(normMode)
  if (!isDeduct && !isAdd) {
    return new Response(
      JSON.stringify({ success: false, error: 'invalid_mode', message: 'mode must be "add" or "deduct"' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  const numPoints = points !== undefined && points !== null && points !== '' ? Math.trunc(Number(points)) : NaN
  if (Number.isFinite(numPoints) && numPoints <= 0) {
    return new Response(
      JSON.stringify({ success: false, error: 'invalid_amount', message: 'points must be a positive number; use mode to add or deduct' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
  if (isDeduct && !Number.isFinite(numPoints)) {
    return new Response(
      JSON.stringify({ success: false, error: 'invalid_amount', message: 'points is required when mode is "deduct"' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (isDeduct && numPoints > 1_000_000) {
    return new Response(
      JSON.stringify({ success: false, error: 'invalid_amount', message: 'points exceeds maximum single deduction' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Enforce a strict server-side cap on client-supplied ad reward claims so a user
  // cannot inject arbitrary points (e.g. points: 1000000000) into their balance.
  if (isAdd && Number.isFinite(numPoints)) {
    const adCfg = await getConfigs(supabase, ['points_per_ad', 'max_points_per_ad_claim'])
    const pointsPerAd = Math.max(1, Number(adCfg.points_per_ad) || 10)
    const maxPerClaim = Math.max(pointsPerAd, Number(adCfg.max_points_per_ad_claim) || 50)
    if (numPoints > maxPerClaim) {
      return new Response(
        JSON.stringify({
          success: false,
          error: 'amount_exceeds_limit',
          message: `Ad reward points cannot exceed the server-configured maximum (${maxPerClaim})`,
        }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
  }

  const { data, error } = isDeduct
    ? await supabase.rpc('spend_points_once', {
        p_client_type: client_type,
        p_user_id: String(user_id),
        p_ref_id: refId,
        p_amount: numPoints
      })
    : await supabase.rpc('claim_ad_points', {
        p_client_type: client_type,
        p_user_id: String(user_id),
        p_ad_id: refId,
        p_points: Number.isFinite(numPoints) ? numPoints : null
      })

  if (error) {
    console.error('claim_ad_points RPC error:', error)
    return new Response(
      JSON.stringify({ success: false, error: 'Failed to update points' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  const statusCode = data?.success === true ? 200 : 400
  return new Response(
    JSON.stringify(data),
    { status: statusCode, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}
