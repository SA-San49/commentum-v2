import { handleAddCommand, handleRegisterCommand, handleHelpCommand, getAvailableServers } from './info.ts'
import { handleWarnCommand, handleUnwarnCommand, handleMuteCommand, handleUnmuteCommand, handleBanCommand, handleUnbanCommand, handleShadowbanCommand, handleUnshadowbanCommand, handlePinCommand, handleUnpinCommand, handleLockCommand, handleUnlockCommand, handleDeleteCommand, handleResolveCommand } from './moderation.ts'
import { handlePromoteCommand, handleDemoteCommand, handleConfigCommand, handleReportCommand } from './management.ts'
import { handleNotificationsCommand } from './notifications.ts'
import { handleUserCommand, handleCommentCommand, handleStatsCommand, handleQueueCommand, handleModlogCommand, handleNoteCommand, handleBansCommand, handleLeaderboardCommand, handleMyPointsCommand, handlePurgeCommand, handleAuditCommand, handleSyncStatusCommand, handleAnnouncementsCommand, handleCustomizationsCommand } from './profile.ts'
import { handlePointsGiveCommand, handlePointsDeductCommand, handlePointsCheckCommand, handlePointsUndoCommand } from './points.ts'
import { handleAutocomplete, handleSearchCommentsCommand, handleSearchPageInteraction } from './search.ts'
import { createModalResponse, createDiscordResponse } from '../utils.ts'
import { queueFcmNotification } from '../../shared/fcmNotifications.ts'
import { queueDiscordNotification } from '../../shared/discordNotifications.ts'
import { getDanModAuth, danDeleteComment } from '../../shared/dantotsuClient.ts'
import { getUserRole, canModerate, resolveEffectiveTargetRole, isSameProviderIdentity, STAFF_ROLES } from '../../shared/auth.ts'

// Discord interaction types
const InteractionType = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,  // Button clicks
  APPLICATION_COMMAND_AUTOCOMPLETE: 4,
  MODAL_SUBMIT: 5
}

// Handle modal submissions (type 5)
async function handleModalSubmit(supabase: any, interaction: any): Promise<Response> {
  const { data, member, user } = interaction
  const customId = data?.custom_id
  const components = data?.components || []

  if (!customId) {
    return new Response(
      JSON.stringify({ type: 4, data: { content: '❌ Invalid modal submission', flags: 64 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }

  const userId = user?.id || member?.user?.id
  const username = user?.username || member?.user?.username || 'Unknown'

  // Get user registration and role
  const { data: registration } = await supabase
    .from('discord_users')
    .select('*')
    .eq('discord_user_id', userId)
    .eq('is_active', true)
    .single()

  const userRole = await resolveRole(supabase, userId, registration)

  // Enforce staff authorization on ALL moderation modal submissions
  if (!(STAFF_ROLES as readonly string[]).includes(userRole)) {
    return new Response(
      JSON.stringify({ type: 4, data: { content: '❌ Insufficient permissions for moderation actions.', flags: 64 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }

  // Extract reason from modal input
  let reason = ''
  for (const component of components) {
    for (const inner of component.components || []) {
      if (inner.custom_id === 'reason_input' && inner.value) {
        reason = inner.value.trim()
      }
    }
  }

  if (!reason) {
    return new Response(
      JSON.stringify({ type: 4, data: { content: '❌ Reason is required', flags: 64 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }

  // Parse custom_id (format: modal_action:id1:id2)
  const parts = customId.split(':')
  const action = parts[0]
  const id1 = parts[1]
  const id2 = parts[2]

  console.log(`Modal submitted: ${customId} by ${username} (${userRole}), reason: ${reason}`)

  try {
    switch (action) {
      case 'modal_delete': {
        // modal_delete:commentId:userId
        const commentId = id1
        const { data: comment } = await supabase
          .from('comments')
          .select('id, user_id, user_role, username, client_type, content, media_id, media_type, media_title')
          .eq('id', commentId)
          .single()
        const regProvider = registration?.platform_type || registration?.platform
        if (comment && !isSameProviderIdentity(comment.client_type, comment.user_id, regProvider, registration?.platform_user_id)) {
          const effectiveAuthorRole = await resolveEffectiveTargetRole(supabase, comment.client_type, comment.user_id, comment.user_role)
          if (!canModerate(userRole, effectiveAuthorRole)) {
            return createDiscordResponse('❌ Cannot delete comment from a user with equal or higher role.', true)
          }
        }
        const { error } = await supabase
          .from('comments')
          .update({ deleted: true, deleted_at: new Date().toISOString(), deleted_by: userId })
          .eq('id', commentId)
        if (error) throw error
        // FCM: Notify comment author
        if (comment && comment.user_id !== id2) {
          queueFcmNotification({
            type: 'comment_deleted',
            targetUserId: comment.user_id,
            targetClientType: comment.client_type || 'anilist',
            moderator: { id: userId, username: username },
            reason: reason,
          })
        }
        // Discord: Notify mod channel about deletion
        queueDiscordNotification({
          type: 'comment_deleted',
          comment: {
            id: commentId,
            user_id: comment?.user_id || id2,
            username: comment?.username,
            content: comment?.content,
            client_type: comment?.client_type,
            media_id: comment?.media_id,
            media_type: comment?.media_type,
            media_title: comment?.media_title,
          },
          moderator: { id: userId, username: username },
          reason,
        })

        // Queue Dantotsu 2-way mod delete sync in background - NON-BLOCKING
        const danSyncPromise = (async () => {
          try {
            const { data: mapping } = await supabase
              .from('dantotsu_id_mappings')
              .select('dantotsu_comment_id')
              .eq('commentum_id', commentId)
              .maybeSingle()

            if (mapping?.dantotsu_comment_id) {
              const auth = await getDanModAuth(supabase)
              if (auth) {
                const success = await danDeleteComment({
                  authToken: auth.authToken,
                  danCommentId: mapping.dantotsu_comment_id,
                })
                console.log(`[DantotsuSync] Discord mod deleted comment ${commentId} on Dantotsu (${mapping.dantotsu_comment_id}): ${success}`)
              }
            }
          } catch (err) {
            console.error('[DantotsuSync] Error syncing Discord mod delete to Dantotsu:', err)
          }
        })()
        // @ts-ignore
        if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime.waitUntil) {
          // @ts-ignore
          EdgeRuntime.waitUntil(danSyncPromise)
        }

        return createDiscordResponse(`✅ Comment \`${commentId}\` deleted! Reason: ${reason}`)
      }

      case 'modal_warn': {
        // modal_warn:userId
        const targetUserId = id1
        const { data: targetUsers } = await supabase
          .from('commentum_users')
          .select('commentum_client_type, commentum_user_role, commentum_user_warnings')
          .eq('commentum_user_id', targetUserId)
        for (const u of targetUsers || []) {
          const effectiveTargetRole = await resolveEffectiveTargetRole(supabase, u.commentum_client_type, targetUserId, u.commentum_user_role)
          if (!canModerate(userRole, effectiveTargetRole)) {
            return createDiscordResponse('❌ Cannot warn a user with equal or higher role.', true)
          }
        }

        if (!targetUsers || targetUsers.length === 0) {
          return createDiscordResponse('❌ User not found.', true)
        }

        // Warn user across all platforms
        for (const u of targetUsers) {
          await supabase.rpc('add_user_warning', {
            p_client_type: u.commentum_client_type,
            p_user_id: targetUserId,
            p_warning_reason: reason,
            p_warned_by: userId
          })
          // FCM: Notify warned user
          queueFcmNotification({
            type: 'user_warned',
            targetUserId: targetUserId,
            targetClientType: u.commentum_client_type,
            moderator: { id: userId, username: username },
            reason: reason,
            duration: 'Not specified',
          })
        }

        // Discord: Notify mod channel about warning
        queueDiscordNotification({
          type: 'user_warned',
          user: {
            id: targetUserId,
          },
          moderator: { id: userId, username: username },
          reason,
        })

        const newWarningCount = (targetUsers[0]?.commentum_user_warnings || 0) + 1
        return createDiscordResponse(`⚠️ User \`${targetUserId}\` warned! (Total: ${newWarningCount} warnings)\nReason: ${reason}`)
      }

      case 'modal_mute': {
        // modal_mute:userId
        const targetUserId = id1
        const muteUntil = new Date(Date.now() + 24 * 60 * 60 * 1000) // 24 hours

        // Mute user across all matched platforms (provider-aware role check per row)
        const { data: targetUsers } = await supabase
          .from('commentum_users')
          .select('commentum_client_type, commentum_user_role')
          .eq('commentum_user_id', targetUserId)
        for (const u of targetUsers || []) {
          const effectiveTargetRole = await resolveEffectiveTargetRole(supabase, u.commentum_client_type, targetUserId, u.commentum_user_role)
          if (!canModerate(userRole, effectiveTargetRole)) {
            return createDiscordResponse('❌ Cannot mute a user with equal or higher role.', true)
          }
        }

        for (const u of targetUsers || []) {
          await supabase.rpc('mute_commentum_user', {
            p_client_type: u.commentum_client_type,
            p_user_id: targetUserId,
            p_mute_duration_hours: 24,
            p_mute_reason: reason,
            p_muted_by: userId
          })
          // FCM: Notify muted user
          queueFcmNotification({
            type: 'user_muted',
            targetUserId: targetUserId,
            targetClientType: u.commentum_client_type,
            moderator: { id: userId, username: username },
            reason: reason,
            duration: '24 hours',
          })
        }

        // Discord: Notify mod channel about mute
        queueDiscordNotification({
          type: 'user_muted',
          user: {
            id: targetUserId,
          },
          moderator: { id: userId, username: username },
          reason,
          metadata: {
            duration: '24 hours'
          }
        })

        return createDiscordResponse(`🔇 User \`${targetUserId}\` muted for 24 hours until ${muteUntil.toLocaleString()}!\nReason: ${reason}`)
      }

      case 'modal_ban': {
        // modal_ban:userId
        if (!['admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
          return createDiscordResponse('❌ Only administrators can ban users.', true)
        }
        const targetUserId = id1

        // Ban user across all matched platforms (provider-aware role check per row)
        const { data: targetUsers } = await supabase
          .from('commentum_users')
          .select('commentum_client_type, commentum_user_role')
          .eq('commentum_user_id', targetUserId)
        for (const u of targetUsers || []) {
          const effectiveTargetRole = await resolveEffectiveTargetRole(supabase, u.commentum_client_type, targetUserId, u.commentum_user_role)
          if (!canModerate(userRole, effectiveTargetRole)) {
            return createDiscordResponse('❌ Cannot ban a user with equal or higher role.', true)
          }
        }

        for (const u of targetUsers || []) {
          await supabase.rpc('ban_commentum_user', {
            p_client_type: u.commentum_client_type,
            p_user_id: targetUserId,
            p_ban_reason: reason,
            p_banned_by: userId,
            p_shadow_ban: false
          })
          // FCM: Notify banned user
          queueFcmNotification({
            type: 'user_banned',
            targetUserId: targetUserId,
            targetClientType: u.commentum_client_type,
            moderator: { id: userId, username: username },
            reason: reason,
            duration: 'Permanent',
          })
        }

        // Discord: Notify mod channel about ban
        queueDiscordNotification({
          type: 'user_banned',
          user: {
            id: targetUserId,
          },
          moderator: { id: userId, username: username },
          reason,
          metadata: {
            duration: 'Permanent'
          }
        })

        return createDiscordResponse(`🔨 User \`${targetUserId}\` banned!\nReason: ${reason}`)
      }

      case 'modal_del_warn': {
        // modal_del_warn:commentId:userId
        const commentId = id1
        const targetUserId = id2

        // Fetch comment & user rows first so authority checks are strictly provider-aware
        const { data: comment } = await supabase
          .from('comments')
          .select('id, user_id, user_role, username, client_type, content, media_id, media_type, media_title')
          .eq('id', commentId)
          .single()
        if (comment) {
          const commentAuthorRole = await resolveEffectiveTargetRole(supabase, comment.client_type, comment.user_id, comment.user_role)
          if (!canModerate(userRole, commentAuthorRole)) {
            return createDiscordResponse('❌ Cannot moderate a user with equal or higher role.', true)
          }
        }
        const { data: targetUsersPrecheck } = await supabase
          .from('commentum_users')
          .select('commentum_client_type, commentum_user_role')
          .eq('commentum_user_id', targetUserId)
        for (const u of targetUsersPrecheck || []) {
          const effectiveTargetRole = await resolveEffectiveTargetRole(supabase, u.commentum_client_type, targetUserId, u.commentum_user_role)
          if (!canModerate(userRole, effectiveTargetRole)) {
            return createDiscordResponse('❌ Cannot moderate a user with equal or higher role.', true)
          }
        }
        await supabase
          .from('comments')
          .update({ deleted: true, deleted_at: new Date().toISOString(), deleted_by: userId })
          .eq('id', commentId)

        // FCM: Notify comment author about deletion
        if (comment && comment.user_id !== targetUserId) {
          queueFcmNotification({
            type: 'comment_deleted',
            targetUserId: comment.user_id,
            targetClientType: comment.client_type || 'anilist',
            moderator: { id: userId, username: username },
            reason: reason,
          })
        }

        // Warn user
        const { data: targetUsers } = await supabase
          .from('commentum_users')
          .select('commentum_client_type')
          .eq('commentum_user_id', targetUserId)
        for (const u of targetUsers || []) {
          await supabase.rpc('add_user_warning', {
            p_client_type: u.commentum_client_type,
            p_user_id: targetUserId,
            p_warning_reason: reason,
            p_warned_by: userId
          })
          // FCM: Notify warned user
          queueFcmNotification({
            type: 'user_warned',
            targetUserId: targetUserId,
            targetClientType: u.commentum_client_type,
            moderator: { id: userId, username: username },
            reason: reason,
            duration: 'Not specified',
          })
        }

        // Discord: Notify mod channel about delete+warn
        queueDiscordNotification({
          type: 'comment_deleted',
          comment: {
            id: commentId,
            user_id: comment?.user_id || targetUserId,
            username: comment?.username,
            content: comment?.content,
            client_type: comment?.client_type,
            media_id: comment?.media_id,
            media_type: comment?.media_type,
            media_title: comment?.media_title,
          },
          moderator: { id: userId, username: username },
          reason,
        })
        queueDiscordNotification({
          type: 'user_warned',
          user: {
            id: targetUserId,
          },
          moderator: { id: userId, username: username },
          reason,
        })

        return createDiscordResponse(`🗑️⚠️ Comment deleted and user \`${targetUserId}\` warned!\nReason: ${reason}`)
      }

      case 'modal_del_ban': {
        // modal_del_ban:commentId:userId
        if (!['admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
          return createDiscordResponse('❌ Only administrators can ban users.', true)
        }
        const commentId = id1
        const targetUserId = id2

        // Fetch comment & user rows first so authority checks are strictly provider-aware
        const { data: comment } = await supabase
          .from('comments')
          .select('id, user_id, user_role, username, client_type, content, media_id, media_type, media_title')
          .eq('id', commentId)
          .single()
        if (comment) {
          const commentAuthorRole = await resolveEffectiveTargetRole(supabase, comment.client_type, comment.user_id, comment.user_role)
          if (!canModerate(userRole, commentAuthorRole)) {
            return createDiscordResponse('❌ Cannot ban a user with equal or higher role.', true)
          }
        }
        const { data: targetUsersBanPrecheck } = await supabase
          .from('commentum_users')
          .select('commentum_client_type, commentum_user_role')
          .eq('commentum_user_id', targetUserId)
        for (const u of targetUsersBanPrecheck || []) {
          const effectiveTargetRole = await resolveEffectiveTargetRole(supabase, u.commentum_client_type, targetUserId, u.commentum_user_role)
          if (!canModerate(userRole, effectiveTargetRole)) {
            return createDiscordResponse('❌ Cannot ban a user with equal or higher role.', true)
          }
        }
        await supabase
          .from('comments')
          .update({ deleted: true, deleted_at: new Date().toISOString(), deleted_by: userId })
          .eq('id', commentId)

        // FCM: Notify comment author about deletion
        if (comment && comment.user_id !== targetUserId) {
          queueFcmNotification({
            type: 'comment_deleted',
            targetUserId: comment.user_id,
            targetClientType: comment.client_type || 'anilist',
            moderator: { id: userId, username: username },
            reason: reason,
          })
        }

        // Ban user
        const { data: targetUsers } = await supabase
          .from('commentum_users')
          .select('commentum_client_type')
          .eq('commentum_user_id', targetUserId)
        for (const u of targetUsers || []) {
          await supabase.rpc('ban_commentum_user', {
            p_client_type: u.commentum_client_type,
            p_user_id: targetUserId,
            p_ban_reason: reason,
            p_banned_by: userId,
            p_shadow_ban: false
          })
          // FCM: Notify banned user
          queueFcmNotification({
            type: 'user_banned',
            targetUserId: targetUserId,
            targetClientType: u.commentum_client_type,
            moderator: { id: userId, username: username },
            reason: reason,
            duration: 'Permanent',
          })
        }

        // Discord: Notify mod channel about delete+ban
        queueDiscordNotification({
          type: 'comment_deleted',
          comment: {
            id: commentId,
            user_id: comment?.user_id || targetUserId,
            username: comment?.username,
            content: comment?.content,
            client_type: comment?.client_type,
            media_id: comment?.media_id,
            media_type: comment?.media_type,
            media_title: comment?.media_title,
          },
          moderator: { id: userId, username: username },
          reason,
        })
        queueDiscordNotification({
          type: 'user_banned',
          user: {
            id: targetUserId,
          },
          moderator: { id: userId, username: username },
          reason,
          metadata: {
            duration: 'Permanent'
          }
        })

        return createDiscordResponse(`🗑️🔨 Comment deleted and user \`${targetUserId}\` banned!\nReason: ${reason}`)
      }

      default:
        return createDiscordResponse(`❌ Unknown modal action: \`${action}\``, true)
    }
  } catch (error: any) {
    console.error('Modal submission error:', error)
    return createDiscordResponse(`❌ Error: ${error.message}`, true)
  }
}

// Handle button interactions from notification messages
async function handleButtonInteraction(supabase: any, interaction: any): Promise<Response> {
  const { data, member, user, message } = interaction
  const customId = data?.custom_id
  
  if (!customId) {
    return new Response(
      JSON.stringify({ type: 4, data: { content: '❌ Invalid button interaction', flags: 64 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }
  
  const userId = user?.id || member?.user?.id
  const username = user?.username || member?.user?.username || 'Unknown'
  
  // Get user registration
  const { data: registration } = await supabase
    .from('discord_users')
    .select('*')
    .eq('discord_user_id', userId)
    .eq('is_active', true)
    .single()
  
  const userRole = await resolveRole(supabase, userId, registration)
  
  // Parse custom_id (format: action:id1:id2)
  const parts = customId.split(':')
  const action = parts[0]
  const id1 = parts[1]
  const id2 = parts[2]
  
  console.log(`Button clicked: ${customId} by ${username} (${userRole})`)
  
  try {
    switch (action) {
      case 'search_page': {
        // search_page:targetPage:sessionId
        if (id1 === 'noop') {
          return new Response(JSON.stringify({ type: 6 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
        }
        const targetPage = parseInt(id1, 10) || 1
        const sessionId = id2
        return await handleSearchPageInteraction(supabase, userId, username, userRole, targetPage, sessionId)
      }

      case 'select_delete_comment':
      case 'mod_delete': {
        // select_delete_comment:userId or mod_delete:commentId:userId
        if (!['moderator', 'admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
          return createButtonResponse('❌ Only moderators can delete comments.', true)
        }
        const commentId = action === 'select_delete_comment' ? data?.values?.[0] : id1
        const targetModId = action === 'select_delete_comment' ? id1 : id2

        if (!commentId) {
          return createButtonResponse('❌ No comment selected.', true)
        }

        // Check if already deleted
        const { data: comment } = await supabase
          .from('comments')
          .select('deleted, deleted_by, user_id, user_role, client_type')
          .eq('id', commentId)
          .single()

        if (!comment) {
          return createButtonResponse('❌ Comment not found.', true)
        }

        if (comment?.deleted) {
          // Get mod name who deleted
          const { data: deleter } = await supabase
            .from('discord_users')
            .select('discord_username')
            .eq('discord_user_id', comment.deleted_by)
            .single()
          const deleterName = deleter?.discord_username || comment.deleted_by || 'Unknown'
          return createButtonResponse(`🗑️ Comment already deleted by **${deleterName}**.`, true)
        }

        // Allow user to delete their own comment (provider-aware), or if moderator can moderate target user
        const isSelf = isSameProviderIdentity(comment.client_type, comment.user_id, registration?.platform_type || registration?.platform, registration?.platform_user_id)
        const targetUserRole = await resolveEffectiveTargetRole(supabase, comment.client_type, comment.user_id, comment.user_role)
        if (!isSelf && !canModerate(userRole, targetUserRole)) {
          return createButtonResponse(`❌ Cannot delete comment from **${targetUserRole}**. You need higher role.`, true)
        }

        // Show modal to ask for reason
        return createModalResponse(
          'Delete Comment',
          `modal_delete:${commentId}:${userId}`,
          'Reason for deletion',
          'Why are you deleting this comment? (required)',
          5,
          500
        )
      }
      
      case 'mod_warn': {
        // mod_warn:userId
        if (!['moderator', 'admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
          return createButtonResponse('❌ Only moderators can warn users.', true)
        }
        const targetUserId = id1

        // Check if target user has equal or higher role
        const targetUserRole = await getTargetUserRole(supabase, targetUserId)
        if (!canModerateUser(userRole, targetUserRole)) {
          return createButtonResponse(`❌ Cannot warn **${targetUserRole}**. You need higher role.`, true)
        }

        // Show modal to ask for reason
        return createModalResponse(
          'Warn User',
          `modal_warn:${targetUserId}`,
          'Reason for warning',
          'Why are you warning this user? (required)',
          5,
          500
        )
      }
      
      case 'mod_mute': {
        // mod_mute:userId
        if (!['moderator', 'admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
          return createButtonResponse('❌ Only moderators can mute users.', true)
        }
        const targetUserId = id1

        // Check if target user has equal or higher role
        const targetUserRole = await getTargetUserRole(supabase, targetUserId)
        if (!canModerateUser(userRole, targetUserRole)) {
          return createButtonResponse(`❌ Cannot mute **${targetUserRole}**. You need higher role.`, true)
        }

        // Check if already muted
        const { data: userStatus } = await supabase
          .from('commentum_users')
          .select('commentum_user_muted, commentum_user_muted_until, commentum_user_muted_by')
          .eq('commentum_user_id', targetUserId)
          .limit(1)
          .single()

        if (userStatus?.commentum_user_muted && userStatus?.commentum_user_muted_until && new Date(userStatus.commentum_user_muted_until) > new Date()) {
          // Get mod name who muted
          const { data: muter } = await supabase
            .from('discord_users')
            .select('discord_username')
            .eq('discord_user_id', userStatus.commentum_user_muted_by)
            .single()
          const muterName = muter?.discord_username || userStatus.commentum_user_muted_by || 'Unknown'
          return createButtonResponse(`🔇 User already muted by **${muterName}** until ${new Date(userStatus.commentum_user_muted_until).toLocaleString()}.`, true)
        }

        // Show modal to ask for reason
        return createModalResponse(
          'Mute User',
          `modal_mute:${targetUserId}`,
          'Reason for muting',
          'Why are you muting this user? (required)',
          5,
          500
        )
      }
      
      case 'mod_ban': {
        // mod_ban:userId
        if (!['admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
          return createButtonResponse('❌ Only admins can ban users.', true)
        }
        const targetUserId = id1

        // Check if target user has equal or higher role
        const targetUserRole = await getTargetUserRole(supabase, targetUserId)
        if (!canModerateUser(userRole, targetUserRole)) {
          return createButtonResponse(`❌ Cannot ban **${targetUserRole}**. You need higher role.`, true)
        }

        // Check if already banned
        const { data: userStatus } = await supabase
          .from('commentum_users')
          .select('commentum_user_banned, commentum_user_banned_by')
          .eq('commentum_user_id', targetUserId)
          .limit(1)
          .single()

        if (userStatus?.commentum_user_banned) {
          // Get mod name who banned
          const { data: banner } = await supabase
            .from('discord_users')
            .select('discord_username')
            .eq('discord_user_id', userStatus.commentum_user_banned_by)
            .single()
          const bannerName = banner?.discord_username || userStatus.commentum_user_banned_by || 'Unknown'
          return createButtonResponse(`🔨 User already banned by **${bannerName}**.`, true)
        }

        // Show modal to ask for reason
        return createModalResponse(
          'Ban User',
          `modal_ban:${targetUserId}`,
          'Reason for banning',
          'Why are you banning this user? (required)',
          5,
          500
        )
      }
      
      case 'mod_del_warn': {
        // mod_del_warn:commentId:userId
        if (!['moderator', 'admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
          return createButtonResponse('❌ Only moderators can perform this action.', true)
        }
        const commentId = id1
        const targetUserId = id2

        // Check if target user has equal or higher role
        const targetUserRole = await getTargetUserRole(supabase, targetUserId)
        if (!canModerateUser(userRole, targetUserRole)) {
          return createButtonResponse(`❌ Cannot warn **${targetUserRole}**. You need higher role.`, true)
        }

        // Check if already deleted
        const { data: comment } = await supabase
          .from('comments')
          .select('deleted, deleted_by')
          .eq('id', commentId)
          .single()

        if (comment?.deleted) {
          const { data: deleter } = await supabase
            .from('discord_users')
            .select('discord_username')
            .eq('discord_user_id', comment.deleted_by)
            .single()
          const deleterName = deleter?.discord_username || comment.deleted_by || 'Unknown'
          return createButtonResponse(`🗑️ Comment already deleted by **${deleterName}**.`, true)
        }

        // Show modal to ask for reason
        return createModalResponse(
          'Delete & Warn',
          `modal_del_warn:${commentId}:${targetUserId}`,
          'Reason for action',
          'Why are you deleting and warning? (required)',
          5,
          500
        )
      }

      case 'mod_del_ban': {
        // mod_del_ban:commentId:userId
        if (!['admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
          return createButtonResponse('❌ Only admins can ban users.', true)
        }
        const commentId = id1
        const targetUserId = id2

        // Check if target user has equal or higher role
        const targetUserRole = await getTargetUserRole(supabase, targetUserId)
        if (!canModerateUser(userRole, targetUserRole)) {
          return createButtonResponse(`❌ Cannot ban **${targetUserRole}**. You need higher role.`, true)
        }

        // Check if already deleted and banned
        const { data: comment } = await supabase
          .from('comments')
          .select('deleted, deleted_by')
          .eq('id', commentId)
          .single()

        const { data: userStatus } = await supabase
          .from('commentum_users')
          .select('commentum_user_banned, commentum_user_banned_by')
          .eq('commentum_user_id', targetUserId)
          .limit(1)
          .single()

        if (comment?.deleted && userStatus?.commentum_user_banned) {
          const { data: deleter } = await supabase
            .from('discord_users')
            .select('discord_username')
            .eq('discord_user_id', comment.deleted_by)
            .single()
          const deleterName = deleter?.discord_username || comment.deleted_by || 'Unknown'
          const { data: banner } = await supabase
            .from('discord_users')
            .select('discord_username')
            .eq('discord_user_id', userStatus.commentum_user_banned_by)
            .single()
          const bannerName = banner?.discord_username || userStatus.commentum_user_banned_by || 'Unknown'
          return createButtonResponse(`✅ Already handled: Deleted by **${deleterName}**, Banned by **${bannerName}**.`, true)
        }

        // Show modal to ask for reason
        return createModalResponse(
          'Delete & Ban',
          `modal_del_ban:${commentId}:${targetUserId}`,
          'Reason for action',
          'Why are you deleting and banning? (required)',
          5,
          500
        )
      }
      
      case 'report_approve': {
        // report_approve:commentId:userId
        if (!['moderator', 'admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
          return createButtonResponse('❌ Only moderators can approve reports.', true)
        }
        const commentId = id1
        
        // Check current status
        const { data: comment } = await supabase
          .from('comments')
          .select('report_status')
          .eq('id', commentId)
          .single()
        
        if (comment?.report_status === 'resolved') {
          return createButtonResponse(`✅ Report already resolved.`, true)
        }
        
        const { error } = await supabase
          .from('comments')
          .update({ reported: false, report_status: 'resolved' })
          .eq('id', commentId)
        if (error) throw error

        // Discord: Notify mod channel about report approval
        queueDiscordNotification({
          type: 'report_resolved',
          comment: {
            id: commentId,
          },
          moderator: { id: userId, username: username },
        })

        return createButtonResponse(`✅ Report for comment \`${commentId}\` approved!`)
      }
      
      case 'report_dismiss': {
        // report_dismiss:commentId
        if (!['moderator', 'admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
          return createButtonResponse('❌ Only moderators can dismiss reports.', true)
        }
        const commentId = id1
        
        // Check current status
        const { data: comment } = await supabase
          .from('comments')
          .select('report_status')
          .eq('id', commentId)
          .single()
        
        if (comment?.report_status === 'dismissed') {
          return createButtonResponse(`❌ Report already dismissed.`, true)
        }
        
        const { error } = await supabase
          .from('comments')
          .update({ reported: false, report_status: 'dismissed' })
          .eq('id', commentId)
        if (error) throw error

        // Discord: Notify mod channel about report dismissal
        queueDiscordNotification({
          type: 'report_dismissed',
          comment: {
            id: commentId,
          },
          moderator: { id: userId, username: username },
        })

        return createButtonResponse(`❌ Report for comment \`${commentId}\` dismissed!`)
      }
      
      case 'mod_unpin': {
        // mod_unpin:commentId
        if (!['moderator', 'admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
          return createButtonResponse('❌ Only moderators can unpin comments.', true)
        }
        const commentId = id1
        
        // Check if pinned
        const { data: comment } = await supabase
          .from('comments')
          .select('pinned, pinned_by, user_id, client_type, username, content, media_id, media_type, media_title')
          .eq('id', commentId)
          .single()
        
        if (!comment?.pinned) {
          return createButtonResponse(`📍 Comment is not pinned.`, true)
        }
        
        const { error } = await supabase
          .from('comments')
          .update({ pinned: false, pinned_at: null, pinned_by: null })
          .eq('id', commentId)
        if (error) throw error

        // FCM: Notify comment author
        if (comment.user_id) {
          queueFcmNotification({
            type: 'comment_unpinned',
            targetUserId: comment.user_id,
            targetClientType: comment.client_type,
            comment: {
              id: commentId,
              username: comment.username,
              content: comment.content,
              client_type: comment.client_type,
              media_id: comment.media_id,
              media_type: comment.media_type,
              media_title: comment.media_title,
            },
            moderator: { id: userId, username: username },
          })
        }

        // Discord: Notify mod channel about unpin
        queueDiscordNotification({
          type: 'comment_unpinned',
          comment: {
            id: commentId,
            user_id: comment.user_id,
            username: comment.username,
            content: comment.content,
            client_type: comment.client_type,
            media_id: comment.media_id,
            media_type: comment.media_type,
            media_title: comment.media_title,
          },
          moderator: { id: userId, username: username },
        })

        return createButtonResponse(`📍 Comment \`${commentId}\` unpinned!`)
      }
      
      case 'mod_unlock': {
        // mod_unlock:commentId
        if (!['moderator', 'admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
          return createButtonResponse('❌ Only moderators can unlock threads.', true)
        }
        const commentId = id1
        
        // Check if locked
        const { data: comment } = await supabase
          .from('comments')
          .select('locked, locked_by, user_id, client_type, username, content, media_id, media_type, media_title')
          .eq('id', commentId)
          .single()
        
        if (!comment?.locked) {
          return createButtonResponse(`🔓 Comment is not locked.`, true)
        }
        
        const { error } = await supabase
          .from('comments')
          .update({ locked: false, locked_at: null, locked_by: null })
          .eq('id', commentId)
        if (error) throw error

        // FCM: Notify comment author
        if (comment.user_id) {
          queueFcmNotification({
            type: 'comment_unlocked',
            targetUserId: comment.user_id,
            targetClientType: comment.client_type,
            comment: {
              id: commentId,
              username: comment.username,
              content: comment.content,
              client_type: comment.client_type,
              media_id: comment.media_id,
              media_type: comment.media_type,
              media_title: comment.media_title,
            },
            moderator: { id: userId, username: username },
          })
        }

        // Discord: Notify mod channel about unlock
        queueDiscordNotification({
          type: 'comment_unlocked',
          comment: {
            id: commentId,
            user_id: comment.user_id,
            username: comment.username,
            content: comment.content,
            client_type: comment.client_type,
            media_id: comment.media_id,
            media_type: comment.media_type,
            media_title: comment.media_title,
          },
          moderator: { id: userId, username: username },
        })

        return createButtonResponse(`🔓 Comment \`${commentId}\` unlocked!`)
      }
      
      case 'mod_history': {
        // mod_history:userId - just show info
        const targetUserId = id1
        const { data: userComments } = await supabase
          .from('comments')
          .select('id, content, created_at, deleted')
          .eq('user_id', targetUserId)
          .order('created_at', { ascending: false })
          .limit(5)
        const history = userComments?.map((c: any) => 
          `• \`${c.id}\`: ${c.content?.substring(0, 30) || 'N/A'}... ${c.deleted ? '🗑️' : ''}`
        ).join('\n') || 'No comments found'
        return createButtonResponse(`📋 **User History for \`${targetUserId}\`**\n\n${history}`)
      }
      
      default:
        return createButtonResponse(`❌ Unknown action: \`${action}\``, true)
    }
  } catch (error: any) {
    console.error('Button interaction error:', error)
    return createButtonResponse(`❌ Error: ${error.message}`, true)
  }
}

// Helper to create button response
function createButtonResponse(content: string, ephemeral: boolean = false): Response {
  return new Response(
    JSON.stringify({
      type: 4, // CHANNEL_MESSAGE_WITH_SOURCE
      data: {
        content,
        flags: ephemeral ? 64 : 0
      }
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  )
}


// Resolve the effective role strictly for the registered (platform, platform_user_id) pair.
// Never resolves bare Discord snowflakes or cross-provider numeric IDs.
export async function resolveRole(supabase: any, _discordUserId: string, registration: any): Promise<string> {
  let role = registration?.user_role || 'user'
  const regProvider = registration?.platform_type || registration?.platform
  if (regProvider && registration?.platform_user_id) {
    try {
      const r = await getUserRole(supabase, regProvider, registration.platform_user_id)
      if ((ROLE_HIERARCHY[r] || 0) > (ROLE_HIERARCHY[role] || 0)) role = r
    } catch (_e) { /* keep current */ }
  }
  return role
}

// Role hierarchy for permission checks
const ROLE_HIERARCHY: Record<string, number> = {
  'user': 0,
  'moderator': 1,
  'admin': 2,
  'super_admin': 3,
  'app_owner': 4,
  'owner': 5
}

// Check if moderator can perform action on target (delegates to authoritative shared/auth.ts canModerate)
function canModerateUser(moderatorRole: string, targetRole: string): boolean {
  return canModerate(moderatorRole, targetRole)
}

// Get target user's effective provider-aware role across commentum_users / protected owner / config
async function getTargetUserRole(supabase: any, targetUserId: string, clientType?: string): Promise<string> {
  if (clientType) {
    return await resolveEffectiveTargetRole(supabase, clientType, targetUserId)
  }
  const { data: rows } = await supabase
    .from('commentum_users')
    .select('commentum_client_type, commentum_user_role')
    .eq('commentum_user_id', targetUserId)
  let highest = 'user'
  for (const row of (rows || [])) {
    const r = await resolveEffectiveTargetRole(supabase, row.commentum_client_type, targetUserId, row.commentum_user_role)
    if ((ROLE_HIERARCHY[r] || 0) > (ROLE_HIERARCHY[highest] || 0)) {
      highest = r
    }
  }
  return highest
}

export async function routeInteraction(supabase: any, interaction: any): Promise<Response> {
  const { data, guild_id, member, user } = interaction

  // Handle modal submissions (type 5)
  if (interaction.type === 5) {
    return await handleModalSubmit(supabase, interaction)
  }

  // Handle autocomplete interactions (type 4)
  if (interaction.type === 4) {
    return await handleAutocomplete(supabase, interaction)
  }

  // Handle button clicks and select menus (type 3)
  if (interaction.type === 3) {
    return await handleButtonInteraction(supabase, interaction)
  }

  // Only handle application command interactions (type 2)
  if (interaction.type !== 2) {
    return new Response('Not a command interaction', { status: 400 })
  }

  const commandName = data.name
  // Handle both guild and DM interactions - user info can be in different places
  const userId = user?.id || member?.user?.id
  const username = user?.username || member?.user?.username || 'Unknown'
  const guildId = guild_id
  const guildName = member?.guild?.name || 'Unknown Server'

  // Validate we have a user ID
  if (!userId) {
    console.error('Could not extract user ID from interaction:', JSON.stringify(interaction, null, 2))
    return new Response(
      JSON.stringify({
        type: 4,
        data: {
          content: '❌ Could not identify user. Please try again.',
          flags: 64
        }
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }

  // Get user registration and role
  const { data: registration } = await supabase
    .from('discord_users')
    .select('*')
    .eq('discord_user_id', userId)
    .eq('is_active', true)
    .single()

  const userRole = await resolveRole(supabase, userId, registration)

  // Route to appropriate command handler
  try {
    switch (commandName) {
      // Server Management
      case 'add':
        return await handleAddCommand(supabase, userId, username, data.options, userRole)

      // User Commands
      case 'register':
        return await handleRegisterCommand(supabase, userId, username, guildId, guildName, data.options, registration)
      case 'report':
        return await handleReportCommand(supabase, userId, username, data.options, registration)
      case 'user':
        return await handleUserCommand(supabase, data.options, userRole)
      case 'comment':
        return await handleCommentCommand(supabase, data.options, userRole)
      case 'stats':
        return await handleStatsCommand(supabase, userRole, data.options)
      case 'help':
        return await handleHelpCommand(userRole)

      // Moderator Commands
      case 'warn':
        return await handleWarnCommand(supabase, userId, username, data.options, registration, userRole)
      case 'unwarn':
        return await handleUnwarnCommand(supabase, userId, username, data.options, registration, userRole)
      case 'mute':
        return await handleMuteCommand(supabase, userId, username, data.options, registration, userRole)
      case 'unmute':
        return await handleUnmuteCommand(supabase, userId, username, data.options, registration, userRole)
      case 'pin':
        return await handlePinCommand(supabase, userId, username, data.options, registration, userRole)
      case 'unpin':
        return await handleUnpinCommand(supabase, userId, username, data.options, registration, userRole)
      case 'lock':
        return await handleLockCommand(supabase, userId, username, data.options, registration, userRole)
      case 'unlock':
        return await handleUnlockCommand(supabase, userId, username, data.options, registration, userRole)
      case 'resolve':
        return await handleResolveCommand(supabase, userId, username, data.options, registration, userRole)
      case 'queue':
        return await handleQueueCommand(supabase, data.options, userRole)
      case 'delete':
        return await handleDeleteCommand(supabase, userId, username, data.options, registration, userRole)
      case 'search_comments':
        return await handleSearchCommentsCommand(supabase, userId, username, data.options, userRole)

      // Admin Commands
      case 'ban':
        return await handleBanCommand(supabase, userId, username, data.options, registration, userRole)
      case 'unban':
        return await handleUnbanCommand(supabase, userId, username, data.options, registration, userRole)
      case 'shadowban':
        return await handleShadowbanCommand(supabase, userId, username, data.options, registration, userRole)
      case 'unshadowban':
        return await handleUnshadowbanCommand(supabase, userId, username, data.options, registration, userRole)

      // Points (admin: give / deduct / undo, moderator+: check)
      case 'points_give':
        return await handlePointsGiveCommand(supabase, userId, username, data.options, registration, userRole)
      case 'points_deduct':
        return await handlePointsDeductCommand(supabase, userId, username, data.options, registration, userRole)
      case 'points_check':
        return await handlePointsCheckCommand(supabase, data.options, userRole)
      case 'points_undo':
        return await handlePointsUndoCommand(supabase, userId, username, data.options, registration, userRole)

      // Super Admin Commands
      case 'promote':
        return await handlePromoteCommand(supabase, userId, username, data.options, registration, userRole)
      case 'demote':
        return await handleDemoteCommand(supabase, userId, username, data.options, registration, userRole)
      case 'config':
        return await handleConfigCommand(supabase, userId, username, data.options, registration, userRole)
      case 'notifications':
        return await handleNotificationsCommand(supabase, userId, username, data.options, registration, userRole)

      // Profiles, logs and staff tools
      case 'modlog':
        return await handleModlogCommand(supabase, data.options, userRole)
      case 'note':
        return await handleNoteCommand(supabase, userId, username, data.options, userRole)
      case 'bans':
        return await handleBansCommand(supabase, data.options, userRole)
      case 'leaderboard':
        return await handleLeaderboardCommand(supabase, data.options)
      case 'mypoints':
        return await handleMyPointsCommand(supabase, userId, registration)
      case 'purge':
        return await handlePurgeCommand(supabase, userId, username, data.options, userRole)
      case 'audit':
        return await handleAuditCommand(supabase, data.options, userRole)
      case 'sync_status':
        return await handleSyncStatusCommand(supabase, userRole)
      case 'announcements':
        return await handleAnnouncementsCommand(supabase, data.options)
      case 'customizations':
        return await handleCustomizationsCommand(supabase, data.options, userRole)

      default:
        return new Response(
          JSON.stringify({
            type: 4,
            data: {
              content: '❌ Unknown command. Use `/help` to see available commands.',
              flags: 64
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    }
  } catch (error: any) {
    console.error(`Command ${commandName} error:`, error)
    return new Response(
      JSON.stringify({
        type: 4,
        data: {
          content: `❌ Error executing command: ${error.message}`,
          flags: 64
        }
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }
}
