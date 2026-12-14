import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7/denonext/supabase-js.mjs'
import { verifyAdminAccess, getUserRole, canModerate, getDisplayRole, extractAuthToken, resolveEffectiveTargetRole, normalizeProvider, providerDbVariants } from '../shared/auth.ts'
import { verifyClientToken, VerifiedUser, isClientTypeSupported, normalizeClientType } from '../shared/clientAuth.ts'
import { queueDiscordNotification } from '../shared/discordNotifications.ts'
import { queueFcmNotification } from '../shared/fcmNotifications.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const FIELDS_TO_STRIP = ['ip_address', 'user_agent']

function stripSensitiveFields(obj: any): any {
  if (!obj) return obj
  const stripped: any = {}
  for (const [key, value] of Object.entries(obj)) {
    if (!FIELDS_TO_STRIP.includes(key)) {
      stripped[key] = value
    }
  }
  return stripped
}

/**
 * Provider-aware target resolution for user moderation actions.
 * - If target_client_type is specified, validates it and scopes strictly to that provider.
 * - If omitted and target_user_id matches rows across multiple distinct providers,
 *   fails closed (400) so distinct provider records can never be jointly moderated
 *   are never jointly moderated by accident.
 */
async function resolveModerationTargets(
  supabase: any,
  targetUserId: string,
  targetClientType: string | undefined,
  selectCols: string
): Promise<{ targetUsers?: any[]; errorResponse?: Response }> {
  let query = supabase
    .from('commentum_users')
    .select(selectCols)
    .eq('commentum_user_id', targetUserId)

  if (targetClientType) {
    const normalized = normalizeProvider(targetClientType)
    if (!normalized) {
      return {
        errorResponse: new Response(
          JSON.stringify({ error: 'Invalid target_client_type (only anilist is supported)' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
    }
    query = query.in('commentum_client_type', providerDbVariants(normalized))
  }

  const { data: targetUsers } = await query

  if (!targetUsers || targetUsers.length === 0) {
    return {
      errorResponse: new Response(
        JSON.stringify({ error: 'User not found' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
  }

  if (!targetClientType) {
    const distinctProviders = new Set(
      targetUsers.map((u: any) => normalizeProvider(u.commentum_client_type) || String(u.commentum_client_type || '').toLowerCase())
    )
    if (distinctProviders.size > 1) {
      return {
        errorResponse: new Response(
          JSON.stringify({
            error: 'Multiple providers found for target_user_id; specify target_client_type=anilist explicitly'
          }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
    }
  }

  return { targetUsers }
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

    const reqBody = await req.json()
    const { action, client_type, target_user_id, target_client_type, comment_id, reason, severity, duration, shadow_ban } = reqBody
    const access_token = extractAuthToken(req, reqBody)

    // All moderation actions require client authentication
    if (!client_type || !access_token) {
      return new Response(
        JSON.stringify({ error: 'client_type and access_token are required for moderation actions' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (!isClientTypeSupported(client_type)) {
      return new Response(
        JSON.stringify({ error: 'Unsupported client_type. Only anilist is supported.' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    // Verify the client token with AniList
    const verifiedUser = await verifyClientToken(normalizeClientType(client_type), access_token)
    if (!verifiedUser) {
      return new Response(
        JSON.stringify({ error: 'Invalid or expired access token' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Use provider_user_id as the moderator_id
    const moderator_id = verifiedUser.provider_user_id

    // Validate comment_id if provided (must be integer)
    if (comment_id && (!Number.isInteger(comment_id) || comment_id <= 0)) {
      return new Response(
        JSON.stringify({ error: 'comment_id must be a positive integer' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Verify admin access with verified user_id
    const adminVerification = await verifyAdminAccess(supabase, verifiedUser.provider, moderator_id)
    if (!adminVerification.valid) {
      return new Response(
        JSON.stringify({ error: adminVerification.reason || 'Insufficient permissions' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const moderatorRole = adminVerification.role

    switch (action) {
      case 'pin_comment':
        return await handlePinComment(supabase, { comment_id, moderator_id, reason, moderatorRole, verifiedUser })
      
      case 'unpin_comment':
        return await handleUnpinComment(supabase, { comment_id, moderator_id, reason, verifiedUser })
      
      case 'lock_thread':
        return await handleLockThread(supabase, { comment_id, moderator_id, reason, moderatorRole, verifiedUser })
      
      case 'unlock_thread':
        return await handleUnlockThread(supabase, { comment_id, moderator_id, reason, verifiedUser })
      
      case 'warn_user':
        return await handleWarnUser(supabase, { target_user_id, target_client_type, moderator_id, reason, severity, duration, moderatorRole, verifiedUser })
      
      case 'ban_user':
        return await handleBanUser(supabase, { target_user_id, target_client_type, moderator_id, reason, shadow_ban, duration, moderatorRole, verifiedUser })
      
      case 'unban_user':
        return await handleUnbanUser(supabase, { target_user_id, target_client_type, moderator_id, reason, moderatorRole, verifiedUser })
      
      case 'unwarn_user':
        return await handleUnwarnUser(supabase, { target_user_id, target_client_type, moderator_id, reason, moderatorRole, verifiedUser })
      
      case 'mute_user':
        return await handleMuteUser(supabase, { target_user_id, target_client_type, moderator_id, reason, duration, moderatorRole, verifiedUser })
      
      case 'unmute_user':
        return await handleUnmuteUser(supabase, { target_user_id, target_client_type, moderator_id, reason, moderatorRole, verifiedUser })
      
      case 'get_queue':
        return await handleGetModerationQueue(supabase)
      
      default:
        return new Response(
          JSON.stringify({ error: 'Invalid action' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
    }

  } catch (error) {
    console.error('Moderation API error:', error)
    return new Response(
      JSON.stringify({ error: 'Internal server error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})

async function handlePinComment(supabase: any, params: any) {
  const { comment_id, moderator_id, reason, moderatorRole, verifiedUser } = params

  const { data: comment } = await supabase
    .from('comments')
    .select('*')
    .eq('id', comment_id)
    .single()

  if (!comment) {
    return new Response(
      JSON.stringify({ error: 'Comment not found' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (comment.deleted) {
    return new Response(
      JSON.stringify({ error: 'Cannot pin deleted comment' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (comment.pinned) {
    return new Response(
      JSON.stringify({ error: 'Comment already pinned' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Update comment
  const { data: updatedComment, error } = await supabase
    .from('comments')
    .update({
      pinned: true,
      pinned_at: new Date().toISOString(),
      pinned_by: moderator_id,
      moderated: true,
      moderated_at: new Date().toISOString(),
      moderated_by: moderator_id,
      moderation_reason: reason,
      moderation_action: 'pin'
    })
    .eq('id', comment_id)
    .select()
    .single()

  if (error) throw error

  // Queue Discord notification for pinned comment in background - NON-BLOCKING
  queueDiscordNotification({
    type: 'comment_pinned',
    comment: {
      id: updatedComment.id,
      username: updatedComment.username,
      user_id: updatedComment.user_id,
      content: updatedComment.content,
      client_type: updatedComment.client_type,
      media_id: updatedComment.media_id
    },
    moderator: {
      id: moderator_id,
      username: verifiedUser.username
    },
    media: {
      id: updatedComment.media_id,
      title: updatedComment.media_title,
      type: updatedComment.media_type,
      year: updatedComment.media_year,
      poster: updatedComment.media_poster
    },
    reason
  })

  // FCM: Notify the comment author their comment was pinned
  queueFcmNotification({
    type: 'comment_pinned',
    targetUserId: updatedComment.user_id,
    targetClientType: updatedComment.client_type,
    comment: {
      id: updatedComment.id,
      username: updatedComment.username,
      content: updatedComment.content,
      client_type: updatedComment.client_type,
      media_id: updatedComment.media_id,
      media_type: updatedComment.media_type,
      media_title: updatedComment.media_title,
    },
    moderator: { id: moderator_id, username: verifiedUser.username, avatar: verifiedUser.avatar_url },
    media: { id: updatedComment.media_id, title: updatedComment.media_title, type: updatedComment.media_type },
    reason,
  })

  return new Response(
    JSON.stringify({
      success: true,
      comment: stripSensitiveFields(updatedComment),
      action: 'pinned',
      moderator: {
        id: moderator_id,
        username: verifiedUser.username,
        role: getDisplayRole(moderatorRole)
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

async function handleUnpinComment(supabase: any, params: any) {
  const { comment_id, moderator_id, reason, verifiedUser } = params

  const { data: comment } = await supabase
    .from('comments')
    .select('*')
    .eq('id', comment_id)
    .single()

  if (!comment) {
    return new Response(
      JSON.stringify({ error: 'Comment not found' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (!comment.pinned) {
    return new Response(
      JSON.stringify({ error: 'Comment is not pinned' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Update comment
  const { data: updatedComment, error } = await supabase
    .from('comments')
    .update({
      pinned: false,
      pinned_at: null,
      pinned_by: null,
      moderated: true,
      moderated_at: new Date().toISOString(),
      moderated_by: moderator_id,
      moderation_reason: reason,
      moderation_action: 'unpin'
    })
    .eq('id', comment_id)
    .select()
    .single()

  if (error) throw error

  // Queue Discord notification for unpinned comment in background - NON-BLOCKING
  queueDiscordNotification({
    type: 'comment_unpinned',
    comment: {
      id: updatedComment.id,
      username: updatedComment.username,
      user_id: updatedComment.user_id,
      content: updatedComment.content,
      client_type: updatedComment.client_type,
      media_id: updatedComment.media_id
    },
    moderator: {
      id: moderator_id,
      username: verifiedUser.username
    },
    media: {
      id: updatedComment.media_id,
      title: updatedComment.media_title,
      type: updatedComment.media_type,
      year: updatedComment.media_year,
      poster: updatedComment.media_poster
    },
    reason
  })

  // FCM: Notify the comment author their comment was unpinned
  queueFcmNotification({
    type: 'comment_unpinned',
    targetUserId: updatedComment.user_id,
    targetClientType: updatedComment.client_type,
    comment: {
      id: updatedComment.id,
      username: updatedComment.username,
      content: updatedComment.content,
      client_type: updatedComment.client_type,
      media_id: updatedComment.media_id,
      media_type: updatedComment.media_type,
      media_title: updatedComment.media_title,
    },
    moderator: { id: moderator_id, username: verifiedUser.username, avatar: verifiedUser.avatar_url },
    media: { id: updatedComment.media_id, title: updatedComment.media_title, type: updatedComment.media_type },
    reason,
  })

  return new Response(
    JSON.stringify({
      success: true,
      comment: stripSensitiveFields(updatedComment),
      action: 'unpinned',
      moderator: {
        id: moderator_id,
        username: verifiedUser.username
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

async function handleLockThread(supabase: any, params: any) {
  const { comment_id, moderator_id, reason, moderatorRole, verifiedUser } = params

  const { data: comment } = await supabase
    .from('comments')
    .select('*')
    .eq('id', comment_id)
    .single()

  if (!comment) {
    return new Response(
      JSON.stringify({ error: 'Comment not found' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (comment.locked) {
    return new Response(
      JSON.stringify({ error: 'Comment thread already locked' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Update comment
  const { data: updatedComment, error } = await supabase
    .from('comments')
    .update({
      locked: true,
      locked_at: new Date().toISOString(),
      locked_by: moderator_id,
      moderated: true,
      moderated_at: new Date().toISOString(),
      moderated_by: moderator_id,
      moderation_reason: reason,
      moderation_action: 'lock'
    })
    .eq('id', comment_id)
    .select()
    .single()

  if (error) throw error

  // Queue Discord notification for locked thread in background - NON-BLOCKING
  queueDiscordNotification({
    type: 'comment_locked',
    comment: {
      id: updatedComment.id,
      username: updatedComment.username,
      user_id: updatedComment.user_id,
      content: updatedComment.content,
      client_type: updatedComment.client_type,
      media_id: updatedComment.media_id
    },
    moderator: {
      id: moderator_id,
      username: verifiedUser.username
    },
    media: {
      id: updatedComment.media_id,
      title: updatedComment.media_title,
      type: updatedComment.media_type,
      year: updatedComment.media_year,
      poster: updatedComment.media_poster
    },
    reason
  })

  // FCM: Notify the comment author their thread was locked
  queueFcmNotification({
    type: 'comment_locked',
    targetUserId: updatedComment.user_id,
    targetClientType: updatedComment.client_type,
    comment: {
      id: updatedComment.id,
      username: updatedComment.username,
      content: updatedComment.content,
      client_type: updatedComment.client_type,
      media_id: updatedComment.media_id,
      media_type: updatedComment.media_type,
      media_title: updatedComment.media_title,
    },
    moderator: { id: moderator_id, username: verifiedUser.username, avatar: verifiedUser.avatar_url },
    media: { id: updatedComment.media_id, title: updatedComment.media_title, type: updatedComment.media_type },
    reason,
  })

  return new Response(
    JSON.stringify({
      success: true,
      comment: stripSensitiveFields(updatedComment),
      action: 'locked',
      moderator: {
        id: moderator_id,
        username: verifiedUser.username,
        role: getDisplayRole(moderatorRole)
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

async function handleUnlockThread(supabase: any, params: any) {
  const { comment_id, moderator_id, reason, verifiedUser } = params

  const { data: comment } = await supabase
    .from('comments')
    .select('*')
    .eq('id', comment_id)
    .single()

  if (!comment) {
    return new Response(
      JSON.stringify({ error: 'Comment not found' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (!comment.locked) {
    return new Response(
      JSON.stringify({ error: 'Comment thread is not locked' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Update comment
  const { data: updatedComment, error } = await supabase
    .from('comments')
    .update({
      locked: false,
      locked_at: null,
      locked_by: null,
      moderated: true,
      moderated_at: new Date().toISOString(),
      moderated_by: moderator_id,
      moderation_reason: reason,
      moderation_action: 'unlock'
    })
    .eq('id', comment_id)
    .select()
    .single()

  if (error) throw error

  // Queue Discord notification for unlocked thread in background - NON-BLOCKING
  queueDiscordNotification({
    type: 'comment_unlocked',
    comment: {
      id: updatedComment.id,
      username: updatedComment.username,
      user_id: updatedComment.user_id,
      content: updatedComment.content,
      client_type: updatedComment.client_type,
      media_id: updatedComment.media_id
    },
    moderator: {
      id: moderator_id,
      username: verifiedUser.username
    },
    media: {
      id: updatedComment.media_id,
      title: updatedComment.media_title,
      type: updatedComment.media_type,
      year: updatedComment.media_year,
      poster: updatedComment.media_poster
    },
    reason
  })

  // FCM: Notify the comment author their thread was unlocked
  queueFcmNotification({
    type: 'comment_unlocked',
    targetUserId: updatedComment.user_id,
    targetClientType: updatedComment.client_type,
    comment: {
      id: updatedComment.id,
      username: updatedComment.username,
      content: updatedComment.content,
      client_type: updatedComment.client_type,
      media_id: updatedComment.media_id,
      media_type: updatedComment.media_type,
      media_title: updatedComment.media_title,
    },
    moderator: { id: moderator_id, username: verifiedUser.username, avatar: verifiedUser.avatar_url },
    media: { id: updatedComment.media_id, title: updatedComment.media_title, type: updatedComment.media_type },
    reason,
  })

  return new Response(
    JSON.stringify({
      success: true,
      comment: stripSensitiveFields(updatedComment),
      action: 'unlocked',
      moderator: {
        id: moderator_id,
        username: verifiedUser.username
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

async function handleWarnUser(supabase: any, params: any) {
  const { target_user_id, target_client_type, moderator_id, reason, severity, duration, moderatorRole, verifiedUser } = params

  const resolved = await resolveModerationTargets(
    supabase,
    target_user_id,
    target_client_type,
    'commentum_client_type, commentum_user_role, commentum_user_warnings, commentum_user_notes, commentum_username'
  )
  if (resolved.errorResponse) return resolved.errorResponse
  const targetUsers = resolved.targetUsers!

  const targetUsername = targetUsers[0]?.commentum_username || target_user_id
  const userNotes = targetUsers?.[0]?.commentum_user_notes || ''

  // Check permissions across all platforms & global owner registry
  for (const user of targetUsers) {
    const effectiveRole = await resolveEffectiveTargetRole(supabase, user.commentum_client_type, target_user_id, user.commentum_user_role)
    if (!canModerate(moderatorRole, effectiveRole)) {
      return new Response(
        JSON.stringify({ error: 'Cannot moderate user with equal or higher role' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
  }

  // Use the helper function to add warning to user table
  let warningCount = 0
  for (const user of targetUsers) {
    const { data: newCount } = await supabase
      .rpc('add_user_warning', {
        p_client_type: user.commentum_client_type,
        p_user_id: target_user_id,
        p_warning_reason: reason,
        p_warned_by: moderator_id
      })
    
    if (newCount) {
      warningCount = Math.max(warningCount, newCount)
    }
  }

  // Check for auto-mute/ban thresholds
  const { data: autoMuteThreshold } = await supabase
    .from('config')
    .select('value')
    .eq('key', 'user_max_warnings_before_auto_mute')
    .single()

  const { data: autoBanThreshold } = await supabase
    .from('config')
    .select('value')
    .eq('key', 'user_max_warnings_before_auto_ban')
    .single()

  const muteThreshold = autoMuteThreshold ? parseInt(autoMuteThreshold.value) : 5
  const banThreshold = autoBanThreshold ? parseInt(autoBanThreshold.value) : 10

  let autoAction = ''
  if (warningCount >= banThreshold) {
    // Auto-ban across all platforms
    for (const user of targetUsers) {
      await supabase
        .rpc('ban_commentum_user', {
          p_client_type: user.commentum_client_type,
          p_user_id: target_user_id,
          p_ban_reason: `Auto-ban after ${warningCount} warnings: ${reason}`,
          p_banned_by: moderator_id,
          p_shadow_ban: false
        })
    }
    autoAction = `AUTO-BANNED - User exceeded ${banThreshold} warnings`
  } else if (warningCount >= muteThreshold) {
    // Auto-mute for default duration
    const { data: defaultMuteDuration } = await supabase
      .from('config')
      .select('value')
      .eq('key', 'user_default_mute_duration_hours')
      .single()

    const muteDuration = defaultMuteDuration ? parseInt(defaultMuteDuration.value) : 24
    
    for (const user of targetUsers) {
      await supabase
        .rpc('mute_commentum_user', {
          p_client_type: user.commentum_client_type,
          p_user_id: target_user_id,
          p_mute_duration_hours: muteDuration,
          p_mute_reason: `Auto-mute after ${warningCount} warnings: ${reason}`,
          p_muted_by: moderator_id
        })
    }
    autoAction = `AUTO-MUTED - User exceeded ${muteThreshold} warnings (${muteDuration} hours)`
  }

  // FCM: Notify the warned user
  for (const user of targetUsers) {
    queueFcmNotification({
      type: 'user_warned',
      targetUserId: target_user_id,
      targetClientType: user.commentum_client_type,
      user: { id: target_user_id, username: targetUsername },
      moderator: { id: moderator_id, username: verifiedUser.username, avatar: verifiedUser.avatar_url },
      reason: `${reason}${severity ? ` (${severity})` : ''}`,
      duration: duration || 'Not specified',
    })
  }

  // Queue Discord notification for user warning in background - NON-BLOCKING
  queueDiscordNotification({
    type: 'user_warned',
    user: {
      id: target_user_id,
      username: targetUsername,
      notes: userNotes
    },
    moderator: {
      id: moderator_id,
      username: verifiedUser.username
    },
    reason: `${reason}${severity ? ` (${severity})` : ''}`,
    notes: userNotes
  })

  return new Response(
    JSON.stringify({
      success: true,
      action: severity,
      targetUserId: target_user_id,
      reason,
      duration: duration || null,
      warningCount,
      autoAction,
      moderator: {
        id: moderator_id,
        username: verifiedUser.username,
        role: getDisplayRole(moderatorRole)
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

async function handleBanUser(supabase: any, params: any) {
  const { target_user_id, target_client_type, moderator_id, reason, shadow_ban, duration, moderatorRole, verifiedUser } = params

  // Only admin, super_admin, app_owner, or owner can ban
  if (!['admin', 'super_admin', 'app_owner', 'owner'].includes(moderatorRole)) {
    return new Response(
      JSON.stringify({ error: 'Admin permissions required to ban users' }),
      { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Get target user's current status from commentum_users table, including notes
  const resolved = await resolveModerationTargets(
    supabase,
    target_user_id,
    target_client_type,
    'commentum_client_type, commentum_user_role, commentum_user_notes, commentum_username'
  )
  if (resolved.errorResponse) return resolved.errorResponse
  const targetUsers = resolved.targetUsers!

  // Check permissions across all platforms & global owner registry
  for (const user of targetUsers) {
    const effectiveRole = await resolveEffectiveTargetRole(supabase, user.commentum_client_type, target_user_id, user.commentum_user_role)
    if (!canModerate(moderatorRole, effectiveRole)) {
      return new Response(
        JSON.stringify({ error: 'Cannot ban user with equal or higher role' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
  }

  const targetUsername = targetUsers[0]?.commentum_username || target_user_id
  const userNotes = targetUsers?.[0]?.commentum_user_notes || ''
  const durationText = duration ? `${duration} hours` : 'Permanent'

  // Ban user across all platforms using helper function
  for (const user of targetUsers) {
    await supabase
      .rpc('ban_commentum_user', {
        p_client_type: user.commentum_client_type,
        p_user_id: target_user_id,
        p_ban_reason: reason,
        p_banned_by: moderator_id,
        p_shadow_ban: shadow_ban || false,
        p_duration_hours: duration || null
      })

    // FCM: Notify the banned user
    queueFcmNotification({
      type: shadow_ban ? 'user_shadow_banned' : 'user_banned',
      targetUserId: target_user_id,
      targetClientType: user.commentum_client_type,
      user: { id: target_user_id, username: targetUsername, notes: userNotes },
      moderator: { id: moderator_id, username: verifiedUser.username, avatar: verifiedUser.avatar_url },
      reason,
      duration: durationText,
    })
  }

  // Queue Discord notification for user ban in background - NON-BLOCKING
  queueDiscordNotification({
    type: shadow_ban ? 'user_shadow_banned' : 'user_banned',
    user: {
      id: target_user_id,
      username: targetUsername,
      notes: userNotes
    },
    moderator: {
      id: moderator_id,
      username: verifiedUser.username
    },
    reason,
    notes: userNotes,
    metadata: {
      duration: durationText
    }
  })

  return new Response(
    JSON.stringify({
      success: true,
      action: shadow_ban ? 'shadow_banned' : 'banned',
      targetUserId: target_user_id,
      reason,
      moderator: {
        id: moderator_id,
        username: verifiedUser.username,
        role: getDisplayRole(moderatorRole)
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

async function handleUnbanUser(supabase: any, params: any) {
  const { target_user_id, target_client_type, moderator_id, reason, moderatorRole, verifiedUser } = params

  // Only admin and super_admin can unban
  if (!['admin', 'super_admin', 'app_owner', 'owner'].includes(moderatorRole)) {
    return new Response(
      JSON.stringify({ error: 'Admin permissions required to unban users' }),
      { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Get target users from commentum_users table
  const resolved = await resolveModerationTargets(
    supabase,
    target_user_id,
    target_client_type,
    'commentum_client_type, commentum_username'
  )
  if (resolved.errorResponse) return resolved.errorResponse
  const targetUsers = resolved.targetUsers!

  const targetUsername = targetUsers[0]?.commentum_username || target_user_id

  // Unban user across all platforms by updating the user table
  for (const user of targetUsers) {
    await supabase
      .from('commentum_users')
      .update({
        commentum_user_banned: false,
        commentum_user_banned_until: null,
        commentum_user_shadow_banned: false,
        commentum_user_shadow_banned_until: null,
        commentum_user_muted: false,
        commentum_user_muted_until: null,
        updated_at: new Date().toISOString()
      })
      .eq('commentum_client_type', user.commentum_client_type)
      .eq('commentum_user_id', target_user_id)

    // FCM: Notify the unbanned user
    queueFcmNotification({
      type: 'user_unbanned',
      targetUserId: target_user_id,
      targetClientType: user.commentum_client_type,
      user: { id: target_user_id, username: targetUsername },
      moderator: { id: moderator_id, username: verifiedUser.username, avatar: verifiedUser.avatar_url },
      reason,
    })
  }

  // Queue Discord notification for user unban in background - NON-BLOCKING
  queueDiscordNotification({
    type: 'user_unbanned',
    user: {
      id: target_user_id,
      username: targetUsername,
    },
    moderator: {
      id: moderator_id,
      username: verifiedUser.username
    },
    reason,
  })

  return new Response(
    JSON.stringify({
      success: true,
      action: 'unbanned',
      targetUserId: target_user_id,
      reason,
      moderator: {
        id: moderator_id,
        username: verifiedUser.username,
        role: getDisplayRole(moderatorRole)
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

async function handleUnwarnUser(supabase: any, params: any) {
  const { target_user_id, target_client_type, moderator_id, reason, moderatorRole, verifiedUser } = params

  if (!['moderator', 'admin', 'super_admin', 'app_owner', 'owner'].includes(moderatorRole)) {
    return new Response(
      JSON.stringify({ error: 'Moderator permissions required to unwarn users' }),
      { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Get target user from commentum_users
  const resolved = await resolveModerationTargets(
    supabase,
    target_user_id,
    target_client_type,
    'commentum_client_type, commentum_user_role, commentum_user_warnings, commentum_username'
  )
  if (resolved.errorResponse) return resolved.errorResponse
  const targetUsers = resolved.targetUsers!

  const targetUsername = targetUsers[0]?.commentum_username || target_user_id

  // Check permissions using authoritative effective role
  for (const user of targetUsers) {
    const effectiveRole = await resolveEffectiveTargetRole(supabase, user.commentum_client_type, target_user_id, user.commentum_user_role)
    if (!canModerate(moderatorRole, effectiveRole)) {
      return new Response(
        JSON.stringify({ error: 'Cannot moderate user with equal or higher role' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
  }

  if (!targetUsers[0].commentum_user_warnings || targetUsers[0].commentum_user_warnings <= 0) {
    return new Response(
      JSON.stringify({ error: 'User has no warnings to remove' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Remove warning using helper function across all platforms
  let newWarningCount = 0
  for (const user of targetUsers) {
    const { data: count, error: rpcError } = await supabase
      .rpc('unwarn_commentum_user', {
        p_client_type: user.commentum_client_type,
        p_user_id: target_user_id,
        p_reason: reason || 'Warning removed by moderator',
        p_unwarned_by: moderator_id
      })
    if (rpcError) throw rpcError
    if (count !== null) newWarningCount = count

    // FCM: Notify the unwarned user
    queueFcmNotification({
      type: 'user_unwarned',
      targetUserId: target_user_id,
      targetClientType: user.commentum_client_type,
      user: { id: target_user_id, username: targetUsername },
      moderator: { id: moderator_id, username: verifiedUser.username, avatar: verifiedUser.avatar_url },
      reason: reason || 'Warning removed by moderator',
    })
  }

  // Queue Discord notification for user unwarn in background - NON-BLOCKING
  queueDiscordNotification({
    type: 'user_unwarned',
    user: {
      id: target_user_id,
      username: targetUsername,
    },
    moderator: {
      id: moderator_id,
      username: verifiedUser.username
    },
    reason: reason || 'Warning removed by moderator',
    metadata: {
      newWarningCount
    }
  })

  return new Response(
    JSON.stringify({
      success: true,
      action: 'unwarned',
      targetUserId: target_user_id,
      reason,
      warningCount: newWarningCount,
      moderator: {
        id: moderator_id,
        username: verifiedUser.username,
        role: getDisplayRole(moderatorRole)
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

async function handleMuteUser(supabase: any, params: any) {
  const { target_user_id, target_client_type, moderator_id, reason, duration, moderatorRole, verifiedUser } = params

  if (!['moderator', 'admin', 'super_admin', 'app_owner', 'owner'].includes(moderatorRole)) {
    return new Response(
      JSON.stringify({ error: 'Moderator permissions required to mute users' }),
      { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  const resolved = await resolveModerationTargets(
    supabase,
    target_user_id,
    target_client_type,
    'commentum_client_type, commentum_user_role, commentum_user_notes, commentum_username'
  )
  if (resolved.errorResponse) return resolved.errorResponse
  const targetUsers = resolved.targetUsers!

  const targetUsername = targetUsers[0]?.commentum_username || target_user_id
  const userNotes = targetUsers?.[0]?.commentum_user_notes || ''

  for (const user of targetUsers) {
    const effectiveRole = await resolveEffectiveTargetRole(supabase, user.commentum_client_type, target_user_id, user.commentum_user_role)
    if (!canModerate(moderatorRole, effectiveRole)) {
      return new Response(
        JSON.stringify({ error: 'Cannot mute user with equal or higher role' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
  }

  let muteDuration = duration || 24
  if (!duration) {
    const { data: muteConfig } = await supabase
      .from('config')
      .select('value')
      .eq('key', 'user_default_mute_duration_hours')
      .single()
    muteDuration = muteConfig ? parseInt(muteConfig.value) : 24
  }

  for (const user of targetUsers) {
    await supabase.rpc('mute_commentum_user', {
      p_client_type: user.commentum_client_type,
      p_user_id: target_user_id,
      p_mute_duration_hours: muteDuration,
      p_mute_reason: reason,
      p_muted_by: moderator_id
    })

    queueFcmNotification({
      type: 'user_muted',
      targetUserId: target_user_id,
      targetClientType: user.commentum_client_type,
      user: { id: target_user_id, username: targetUsername },
      moderator: { id: moderator_id, username: verifiedUser.username, avatar: verifiedUser.avatar_url },
      reason,
      duration: `${muteDuration} hours`,
    })
  }

  queueDiscordNotification({
    type: 'user_muted',
    user: {
      id: target_user_id,
      username: targetUsername,
      notes: userNotes
    },
    moderator: {
      id: moderator_id,
      username: verifiedUser.username
    },
    reason,
    notes: userNotes,
    metadata: {
      duration: `${muteDuration} hours`
    }
  })

  return new Response(
    JSON.stringify({
      success: true,
      action: 'muted',
      targetUserId: target_user_id,
      reason,
      duration: muteDuration,
      moderator: {
        id: moderator_id,
        username: verifiedUser.username,
        role: getDisplayRole(moderatorRole)
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

async function handleUnmuteUser(supabase: any, params: any) {
  const { target_user_id, target_client_type, moderator_id, reason, moderatorRole, verifiedUser } = params

  if (!['moderator', 'admin', 'super_admin', 'app_owner', 'owner'].includes(moderatorRole)) {
    return new Response(
      JSON.stringify({ error: 'Moderator permissions required to unmute users' }),
      { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  const resolved = await resolveModerationTargets(
    supabase,
    target_user_id,
    target_client_type,
    'commentum_client_type, commentum_username'
  )
  if (resolved.errorResponse) return resolved.errorResponse
  const targetUsers = resolved.targetUsers!

  const targetUsername = targetUsers[0]?.commentum_username || target_user_id

  for (const user of targetUsers) {
    await supabase
      .from('commentum_users')
      .update({
        commentum_user_muted: false,
        commentum_user_muted_until: null,
        updated_at: new Date().toISOString()
      })
      .eq('commentum_client_type', user.commentum_client_type)
      .eq('commentum_user_id', target_user_id)

    queueFcmNotification({
      type: 'user_unmuted',
      targetUserId: target_user_id,
      targetClientType: user.commentum_client_type,
      user: { id: target_user_id, username: targetUsername },
      moderator: { id: moderator_id, username: verifiedUser.username, avatar: verifiedUser.avatar_url },
      reason: reason || 'Manual unmute',
    })
  }

  // Queue Discord notification for user unmute in background - NON-BLOCKING
  queueDiscordNotification({
    type: 'user_unmuted',
    user: {
      id: target_user_id,
      username: targetUsername,
    },
    moderator: {
      id: moderator_id,
      username: verifiedUser.username
    },
    reason: reason || 'Manual unmute',
  })

  return new Response(
    JSON.stringify({
      success: true,
      action: 'unmuted',
      targetUserId: target_user_id,
      reason: reason || 'Manual unmute',
      moderator: {
        id: moderator_id,
        username: verifiedUser.username,
        role: getDisplayRole(moderatorRole)
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

async function handleGetModerationQueue(supabase: any) {
  // Get comments that need moderation
  const { data: comments, error } = await supabase
    .from('comments')
    .select('*')
    .eq('reported', true)
    .eq('report_status', 'pending')
    .order('created_at', { ascending: false })
    .limit(100)

  if (error) throw error

  return new Response(
    JSON.stringify({
      comments: (comments || []).map(stripSensitiveFields),
      total: comments.length
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}
