import { createDiscordResponse, createErrorResponse, createCommentEmbed, createUserEmbed, createModerationEmbed } from '../utils.ts'
import { canModerate, canAssignRole, resolveEffectiveTargetRole, isProtectedOwner, isProtectedOwnerIdentity, writeOwnershipAuditLog, normalizeProvider, providerDbVariants, formatProviderIdentity, parseProviderIdentity, isSameProviderIdentity } from '../../shared/auth.ts'
import { queueFcmNotification } from '../../shared/fcmNotifications.ts'
import { queueDiscordNotification } from '../../shared/discordNotifications.ts'

// Handle ban command
export async function handleBanCommand(supabase: any, moderatorId: string, moderatorName: string, options: any[], registration: any, userRole: string) {
  try {
    // Only admin and super_admin can ban
    if (!['admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
      return createErrorResponse('Only administrators can ban users.')
    }

    const targetUserId = options?.find((opt: any) => opt.name === 'user_id')?.value
    const reason = options?.find((opt: any) => opt.name === 'reason')?.value
    const shadow = options?.find((opt: any) => opt.name === 'shadow')?.value || false
    const duration = options?.find((opt: any) => opt.name === 'duration')?.value || null

    if (!targetUserId || !reason) {
      return createErrorResponse('user_id and reason are required.')
    }

    // Get target user's current status from commentum_users table
    const { data: targetUsers } = await supabase
      .from('commentum_users')
      .select('commentum_client_type, commentum_user_role')
      .eq('commentum_user_id', targetUserId)

    if (!targetUsers || targetUsers.length === 0) {
      return createErrorResponse('User not found in the system.')
    }

    // Check permissions across all platforms using authoritative effective role
    for (const user of targetUsers) {
      const effectiveRole = await resolveEffectiveTargetRole(supabase, user.commentum_client_type, targetUserId, user.commentum_user_role)
      if (!canModerate(userRole, effectiveRole)) {
        return createErrorResponse('Cannot ban user with equal or higher role.')
      }
    }

    // Ban user across all platforms using helper function
    for (const user of targetUsers) {
      await supabase
        .rpc('ban_commentum_user', {
          p_client_type: user.commentum_client_type,
          p_user_id: targetUserId,
          p_ban_reason: reason,
          p_banned_by: moderatorId,
          p_shadow_ban: shadow,
          p_duration_hours: duration || null
        })

      // FCM: Notify banned user
      queueFcmNotification({
        type: shadow ? 'user_shadow_banned' : 'user_banned',
        targetUserId: targetUserId,
        targetClientType: user.commentum_client_type,
        moderator: { id: moderatorId, username: moderatorName },
        reason: reason,
        duration: duration ? `${duration} hours` : 'Permanent',
      })
    }

    const durationText = duration ? `${duration} hours` : 'Permanent'

    // Discord: Notify mod channel about ban
    queueDiscordNotification({
      type: shadow ? 'user_shadow_banned' : 'user_banned',
      user: {
        id: targetUserId,
      },
      moderator: {
        id: moderatorId,
        username: moderatorName,
      },
      reason,
      metadata: {
        duration: durationText
      }
    })

    return createModerationEmbed(
      shadow ? 'shadow ban' : 'ban',
      targetUserId,
      `<@${moderatorId}>`,
      reason,
      `${shadow ? 'User can still post but others cannot see their content' : 'User cannot post or interact'} | Duration: ${durationText}`
    )

  } catch (error: any) {
    console.error('Ban command error:', error)
    return createErrorResponse(`Failed to ban user: ${error.message}`)
  }
}

// Handle unban command
export async function handleUnbanCommand(supabase: any, moderatorId: string, moderatorName: string, options: any[], registration: any, userRole: string) {
  try {
    // Only admin and super_admin can unban
    if (!['admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
      return createErrorResponse('Only administrators can unban users.')
    }

    const targetUserId = options?.find((opt: any) => opt.name === 'user_id')?.value
    const reason = options?.find((opt: any) => opt.name === 'reason')?.value || 'Ban lifted by admin'

    if (!targetUserId) {
      return createErrorResponse('user_id is required.')
    }

    // Get target users from commentum_users table
    const { data: targetUsers } = await supabase
      .from('commentum_users')
      .select('commentum_client_type')
      .eq('commentum_user_id', targetUserId)

    if (!targetUsers || targetUsers.length === 0) {
      return createErrorResponse('User not found in the system.')
    }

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
        .eq('commentum_user_id', targetUserId)

      // FCM: Notify unbanned user
      queueFcmNotification({
        type: 'user_unbanned',
        targetUserId: targetUserId,
        targetClientType: user.commentum_client_type,
        moderator: { id: moderatorId, username: moderatorName },
        reason: reason,
      })
    }

    // Discord: Notify mod channel about unban
    queueDiscordNotification({
      type: 'user_unbanned',
      user: {
        id: targetUserId,
      },
      moderator: {
        id: moderatorId,
        username: moderatorName,
      },
      reason,
    })

    return createDiscordResponse(
      `🔓 **User Unbanned**\n\n` +
      `👤 **User:** ${targetUserId}\n` +
      `🛡️ **Admin:** <@${moderatorId}>\n` +
      `📝 **Reason:** ${reason}\n` +
      `📅 **Time:** ${new Date().toLocaleString()}\n` +
      `✅ **User can now post and interact normally**`
    )

  } catch (error: any) {
    console.error('Unban command error:', error)
    return createErrorResponse(`Failed to unban user: ${error.message}`)
  }
}

// Handle shadowban command
export async function handleShadowbanCommand(supabase: any, moderatorId: string, moderatorName: string, options: any[], registration: any, userRole: string) {
  try {
    // Only admin and super_admin can shadowban
    if (!['admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
      return createErrorResponse('Only administrators can shadow ban users.')
    }

    const targetUserId = options?.find((opt: any) => opt.name === 'user_id')?.value
    const reason = options?.find((opt: any) => opt.name === 'reason')?.value

    if (!targetUserId || !reason) {
      return createErrorResponse('user_id and reason are required.')
    }

    // Get target user's current status from commentum_users table
    const { data: targetUsers } = await supabase
      .from('commentum_users')
      .select('commentum_client_type, commentum_user_role')
      .eq('commentum_user_id', targetUserId)

    if (!targetUsers || targetUsers.length === 0) {
      return createErrorResponse('User not found in the system.')
    }

    // Check permissions across all platforms using authoritative effective role
    for (const user of targetUsers) {
      const effectiveRole = await resolveEffectiveTargetRole(supabase, user.commentum_client_type, targetUserId, user.commentum_user_role)
      if (!canModerate(userRole, effectiveRole)) {
        return createErrorResponse('Cannot shadow ban user with equal or higher role.')
      }
    }

    // Shadow ban user across all platforms using helper function
    for (const user of targetUsers) {
      await supabase
        .rpc('ban_commentum_user', {
          p_client_type: user.commentum_client_type,
          p_user_id: targetUserId,
          p_ban_reason: reason,
          p_banned_by: moderatorId,
          p_shadow_ban: true
        })

      // FCM: Notify shadowbanned user
      queueFcmNotification({
        type: 'user_shadow_banned',
        targetUserId: targetUserId,
        targetClientType: user.commentum_client_type,
        moderator: { id: moderatorId, username: moderatorName },
        reason: reason,
        duration: 'Permanent',
      })
    }

    // Discord: Notify mod channel about shadowban
    queueDiscordNotification({
      type: 'user_shadow_banned',
      user: {
        id: targetUserId,
      },
      moderator: {
        id: moderatorId,
        username: moderatorName,
      },
      reason,
      metadata: {
        duration: 'Permanent'
      }
    })

    return createDiscordResponse(
      `👻 **User Shadow Banned**\n\n` +
      `👤 **User:** ${targetUserId}\n` +
      `🛡️ **Admin:** <@${moderatorId}>\n` +
      `📝 **Reason:** ${reason}\n` +
      `📅 **Time:** ${new Date().toLocaleString()}\n\n` +
      `👻 **Shadow Ban Effect:**\n` +
      `• User can still see their own comments\n` +
      `• Other users cannot see their comments\n` +
      `• User is not notified of the ban\n` +
      `• User can still vote and report`
    )

  } catch (error: any) {
    console.error('Shadowban command error:', error)
    return createErrorResponse(`Failed to shadow ban user: ${error.message}`)
  }
}

// Handle unshadowban command
export async function handleUnshadowbanCommand(supabase: any, moderatorId: string, moderatorName: string, options: any[], registration: any, userRole: string) {
  try {
    // Only admin and super_admin can unshadowban
    if (!['admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)) {
      return createErrorResponse('Only administrators can remove shadow bans.')
    }

    const targetUserId = options?.find((opt: any) => opt.name === 'user_id')?.value
    const reason = options?.find((opt: any) => opt.name === 'reason')?.value || 'Shadow ban lifted by admin'

    if (!targetUserId) {
      return createErrorResponse('user_id is required.')
    }

    // Get target users from commentum_users table
    const { data: targetUsers } = await supabase
      .from('commentum_users')
      .select('commentum_client_type')
      .eq('commentum_user_id', targetUserId)

    if (!targetUsers || targetUsers.length === 0) {
      return createErrorResponse('User not found in the system.')
    }

    // Remove shadow ban across all platforms
    for (const user of targetUsers) {
      await supabase
        .from('commentum_users')
        .update({
          commentum_user_shadow_banned: false,
          commentum_user_shadow_banned_until: null,
          updated_at: new Date().toISOString()
        })
        .eq('commentum_client_type', user.commentum_client_type)
        .eq('commentum_user_id', targetUserId)

      // FCM: Notify unshadowbanned user (use correct type)
      queueFcmNotification({
        type: 'user_unshadow_banned',
        targetUserId: targetUserId,
        targetClientType: user.commentum_client_type,
        moderator: { id: moderatorId, username: moderatorName },
        reason: reason,
      })
    }

    // Discord: Notify mod channel about unshadowban
    queueDiscordNotification({
      type: 'user_unshadow_banned',
      user: {
        id: targetUserId,
      },
      moderator: {
        id: moderatorId,
        username: moderatorName,
      },
      reason,
    })

    return createDiscordResponse(
      `👻 **Shadow Ban Removed**\n\n` +
      `👤 **User:** ${targetUserId}\n` +
      `🛡️ **Admin:** <@${moderatorId}>\n` +
      `📝 **Reason:** ${reason}\n` +
      `📅 **Time:** ${new Date().toLocaleString()}\n\n` +
      `✅ **User comments are now visible to everyone again**`
    )

  } catch (error: any) {
    console.error('Unshadowban command error:', error)
    return createErrorResponse(`Failed to remove shadow ban: ${error.message}`)
  }
}

// Handle promote command
export async function handlePromoteCommand(supabase: any, moderatorId: string, moderatorName: string, options: any[], registration: any, userRole: string) {
  try {
    // Only super_admin can promote
    if (!['super_admin', 'app_owner', 'owner'].includes(userRole)) {
      return createErrorResponse('Only super administrators can promote users.')
    }

    const targetUserId = options?.find((opt: any) => opt.name === 'user_id')?.value
    const newRole = options?.find((opt: any) => opt.name === 'role')?.value
    const reason = options?.find((opt: any) => opt.name === 'reason')?.value || 'Promoted by super admin'

    if (!targetUserId || !newRole) {
      return createErrorResponse('user_id and role are required.')
    }

    if (!['moderator', 'admin', 'super_admin', 'app_owner'].includes(newRole)) {
      return createErrorResponse('Role must be moderator, admin, super_admin, or app_owner. Global owner cannot be assigned via /promote.')
    }

    const platformOpt = options?.find((opt: any) => opt.name === 'platform')?.value

    // Get target user's current role(s) from commentum_users table
    let targetQuery = supabase
      .from('commentum_users')
      .select('commentum_client_type, commentum_user_role')
      .eq('commentum_user_id', targetUserId)
    if (platformOpt) {
      const normOpt = normalizeProvider(platformOpt)
      if (!normOpt) {
        return createErrorResponse('Invalid platform. Must be anilist, mal, or simkl.')
      }
      targetQuery = targetQuery.in('commentum_client_type', providerDbVariants(normOpt))
    }
    const { data: targetUsers } = await targetQuery

    if (!targetUsers || targetUsers.length === 0) {
      return createErrorResponse('User not found in the system.')
    }

    // Prevent ambiguous cross-provider mutation when multiple providers share the same numeric ID
    const distinctProviders = Array.from(new Set(targetUsers.map((u: any) => normalizeProvider(u.commentum_client_type)).filter(Boolean)))
    if (distinctProviders.length > 1) {
      return createErrorResponse('Multiple providers share this numeric user_id. Specify the target platform explicitly.')
    }
    const targetProvider = distinctProviders[0] as string
    const targetIdentity = formatProviderIdentity(targetProvider, targetUserId)!
    const targetVariants = providerDbVariants(targetProvider)

    if (isSameProviderIdentity(registration?.platform_type || registration?.platform, registration?.platform_user_id, targetProvider, targetUserId)) {
      return createErrorResponse('Cannot change your own role.')
    }

    if (isProtectedOwner(targetProvider, targetUserId)) {
      return createErrorResponse('Cannot modify the protected global owner account.')
    }

    // Check role assignment permissions using strictly provider-aware effective role
    let previousRole = targetUsers[0].commentum_user_role
    for (const user of targetUsers) {
      const effectiveRole = await resolveEffectiveTargetRole(supabase, user.commentum_client_type, targetUserId, user.commentum_user_role)
      previousRole = effectiveRole
      const roleCheck = canAssignRole(userRole, effectiveRole, newRole)
      if (!roleCheck.allowed) {
        return createErrorResponse(roleCheck.reason || 'Insufficient permissions to assign that role to this user.')
      }
    }

    // Remove provider-qualified identity from all other non-owner role lists first
    await removeFromAllRoles(supabase, targetProvider, targetUserId)

    // Update config to add provider-qualified identity ("provider:user_id") to new role
    const configKey = `${newRole}_users`
    const { data: currentConfig } = await supabase
      .from('config')
      .select('value')
      .eq('key', configKey)
      .single()

    const currentUsers: string[] = currentConfig ? JSON.parse(currentConfig.value) : []
    if (!currentUsers.some((entry) => parseProviderIdentity(entry)?.key === targetIdentity)) {
      currentUsers.push(targetIdentity)
    }

    const { error: updateError } = await supabase
      .from('config')
      .upsert({ key: configKey, value: JSON.stringify(currentUsers), updated_at: new Date().toISOString() }, { onConflict: 'key' })

    if (updateError) throw updateError

    // Update user's role in commentum_users table (strictly provider-scoped)
    await supabase
      .from('commentum_users')
      .update({
        commentum_user_role: newRole,
        updated_at: new Date().toISOString()
      })
      .in('commentum_client_type', targetVariants)
      .eq('commentum_user_id', String(targetUserId))

    // Backfill existing comments strictly for this (provider, user_id)
    await supabase
      .from('comments')
      .update({ user_role: newRole })
      .in('client_type', targetVariants)
      .eq('user_id', String(targetUserId))

    // Update Discord user registration strictly for this (platform, platform_user_id)
    await supabase
      .from('discord_users')
      .update({ user_role: newRole })
      .in('platform', targetVariants)
      .eq('platform_user_id', String(targetUserId))

    await writeOwnershipAuditLog(supabase, {
      event_type: 'discord_role_promote',
      actor_id: String(registration?.platform_user_id || moderatorId),
      actor_role: userRole,
      target_id: String(targetUserId),
      target_role: newRole,
      previous_role: previousRole,
      new_role: newRole,
      reason,
      metadata: { source: 'discord', discord_moderator_id: moderatorId },
    })

    return createModerationEmbed(
      'promote',
      targetUserId,
      `<@${moderatorId}>`,
      reason,
      `From ${previousRole} to ${newRole}`
    )

  } catch (error: any) {
    console.error('Promote command error:', error)
    return createErrorResponse(`Failed to promote user: ${error.message}`)
  }
}

// Handle demote command
export async function handleDemoteCommand(supabase: any, moderatorId: string, moderatorName: string, options: any[], registration: any, userRole: string) {
  try {
    // Only super_admin can demote
    if (!['super_admin', 'app_owner', 'owner'].includes(userRole)) {
      return createErrorResponse('Only super administrators can demote users.')
    }

    const targetUserId = options?.find((opt: any) => opt.name === 'user_id')?.value
    const newRole = options?.find((opt: any) => opt.name === 'role')?.value
    const reason = options?.find((opt: any) => opt.name === 'reason')?.value || 'Demoted by super admin'

    if (!targetUserId || !newRole) {
      return createErrorResponse('user_id and role are required.')
    }

    if (!['user', 'moderator', 'admin', 'super_admin', 'app_owner'].includes(newRole)) {
      return createErrorResponse('Role must be user, moderator, admin, super_admin, or app_owner.')
    }

    const platformOpt = options?.find((opt: any) => opt.name === 'platform')?.value

    // Get target user's current role(s) from commentum_users table
    let targetQuery = supabase
      .from('commentum_users')
      .select('commentum_client_type, commentum_user_role')
      .eq('commentum_user_id', targetUserId)
    if (platformOpt) {
      const normOpt = normalizeProvider(platformOpt)
      if (!normOpt) {
        return createErrorResponse('Invalid platform. Must be anilist, mal, or simkl.')
      }
      targetQuery = targetQuery.in('commentum_client_type', providerDbVariants(normOpt))
    }
    const { data: targetUsers } = await targetQuery

    if (!targetUsers || targetUsers.length === 0) {
      return createErrorResponse('User not found in the system.')
    }

    const distinctProviders = Array.from(new Set(targetUsers.map((u: any) => normalizeProvider(u.commentum_client_type)).filter(Boolean)))
    if (distinctProviders.length > 1) {
      return createErrorResponse('Multiple providers share this numeric user_id. Specify the target platform explicitly.')
    }
    const targetProvider = distinctProviders[0] as string
    const targetIdentity = formatProviderIdentity(targetProvider, targetUserId)!
    const targetVariants = providerDbVariants(targetProvider)

    if (isSameProviderIdentity(registration?.platform_type || registration?.platform, registration?.platform_user_id, targetProvider, targetUserId)) {
      return createErrorResponse('Cannot change your own role.')
    }

    if (isProtectedOwner(targetProvider, targetUserId)) {
      return createErrorResponse('Cannot demote the protected global owner account.')
    }

    // Check role assignment permissions using strictly provider-aware effective role
    let previousRole = targetUsers[0].commentum_user_role
    for (const user of targetUsers) {
      const effectiveRole = await resolveEffectiveTargetRole(supabase, user.commentum_client_type, targetUserId, user.commentum_user_role)
      previousRole = effectiveRole
      const roleCheck = canAssignRole(userRole, effectiveRole, newRole)
      if (!roleCheck.allowed) {
        return createErrorResponse(roleCheck.reason || 'Insufficient permissions to demote this user to that role.')
      }
    }

    // Remove provider-qualified identity from all non-owner role lists
    await removeFromAllRoles(supabase, targetProvider, targetUserId)

    // Add provider-qualified identity to new role if not user
    if (newRole !== 'user') {
      const configKey = `${newRole}_users`
      const { data: currentConfig } = await supabase
        .from('config')
        .select('value')
        .eq('key', configKey)
        .single()

      const currentUsers: string[] = currentConfig ? JSON.parse(currentConfig.value) : []
      if (!currentUsers.some((entry) => parseProviderIdentity(entry)?.key === targetIdentity)) {
        currentUsers.push(targetIdentity)
      }

      const { error: updateError } = await supabase
        .from('config')
        .upsert({ key: configKey, value: JSON.stringify(currentUsers), updated_at: new Date().toISOString() }, { onConflict: 'key' })

      if (updateError) throw updateError
    }

    // Update user's role in commentum_users table (strictly provider-scoped)
    await supabase
      .from('commentum_users')
      .update({
        commentum_user_role: newRole,
        updated_at: new Date().toISOString()
      })
      .in('commentum_client_type', targetVariants)
      .eq('commentum_user_id', String(targetUserId))

    // Backfill existing comments strictly for this (provider, user_id)
    await supabase
      .from('comments')
      .update({ user_role: newRole })
      .in('client_type', targetVariants)
      .eq('user_id', String(targetUserId))

    // Update Discord user registration strictly for this (platform, platform_user_id)
    await supabase
      .from('discord_users')
      .update({ user_role: newRole })
      .in('platform', targetVariants)
      .eq('platform_user_id', String(targetUserId))

    await writeOwnershipAuditLog(supabase, {
      event_type: 'discord_role_demote',
      actor_id: String(registration?.platform_user_id || moderatorId),
      actor_role: userRole,
      target_id: String(targetUserId),
      target_role: newRole,
      previous_role: previousRole,
      new_role: newRole,
      reason,
      metadata: { source: 'discord', discord_moderator_id: moderatorId },
    })

    return createDiscordResponse(
      `⬇️ **User Demoted**\n\n` +
      `👤 **User:** ${targetUserId}\n` +
      `🎭 **New Role:** ${newRole}\n` +
      `⬇️ **Previous Role:** ${previousRole}\n` +
      `🛡️ **Demoted by:** <@${moderatorId}>\n` +
      `📝 **Reason:** ${reason}\n` +
      `📅 **Time:** ${new Date().toLocaleString()}\n\n` +
      `✅ **User now has ${newRole} permissions**`
    )

  } catch (error: any) {
    console.error('Demote command error:', error)
    return createErrorResponse(`Failed to demote user: ${error.message}`)
  }
}

// Handle config command
export async function handleConfigCommand(supabase: any, moderatorId: string, moderatorName: string, options: any[], registration: any, userRole: string) {
  try {
    // Only super_admin can manage config
    if (!['super_admin', 'app_owner', 'owner'].includes(userRole)) {
      return createErrorResponse('Only super administrators can manage system configuration.')
    }

    const action = options?.find((opt: any) => opt.name === 'action')?.value
    const key = options?.find((opt: any) => opt.name === 'key')?.value
    const value = options?.find((opt: any) => opt.name === 'value')?.value

    if (!action) {
      return createErrorResponse('action is required.')
    }

    if (action === 'view') {
      // Get all configuration
      const { data: configs } = await supabase
        .from('config')
        .select('*')
        .order('key')

      if (!configs || configs.length === 0) {
        return createDiscordResponse('⚙️ **System Configuration**\n\nNo configuration found.')
      }

      const SENSITIVE_KEY_PATTERN = /(secret|token|password|session|webhook|dashboard_staff)/i
      const configList = configs
        .filter((config: any) => !['dashboard_staff_users', 'dashboard_active_sessions'].includes(config.key))
        .map((config: any) => {
          let displayValue: string
          if (SENSITIVE_KEY_PATTERN.test(config.key)) {
            displayValue = '[REDACTED]'
          } else if (config.key.includes('users')) {
            try {
              const parsed = JSON.parse(config.value)
              displayValue = Array.isArray(parsed) ? `[${parsed.length} users]` : '[REDACTED]'
            } catch {
              displayValue = '[invalid json]'
            }
          } else {
            displayValue = config.value
          }
          return `• **${config.key}:** ${displayValue}`
        }).join('\n')

      return createDiscordResponse(`⚙️ **System Configuration**\n\n${configList}`)
    }

    if (action === 'update') {
      if (!key || !value) {
        return createErrorResponse('key and value are required for update action.')
      }

      // Block direct modification of internal auth/session/secret keys via Discord
      const FORBIDDEN_CONFIG_KEYS = new Set(['dashboard_staff_users', 'dashboard_active_sessions'])
      if (FORBIDDEN_CONFIG_KEYS.has(key) || /(secret|token|password|session)/i.test(key)) {
        return createErrorResponse(`Configuration key "${key}" cannot be modified via Discord.`)
      }

      // Restrict role lists and webhook URLs strictly to global owner
      const OWNER_ONLY_CONFIG_KEYS = new Set([
        'owner_users',
        'app_owner_users',
        'super_admin_users',
        'admin_users',
        'moderator_users',
        'discord_webhook_urls',
      ])
      if (OWNER_ONLY_CONFIG_KEYS.has(key) && userRole !== 'owner') {
        return createErrorResponse(`Only the global owner can modify "${key}".`)
      }

      // Validate key exists
      const { data: existingConfig } = await supabase
        .from('config')
        .select('*')
        .eq('key', key)
        .single()

      if (!existingConfig) {
        return createErrorResponse(`Configuration key "${key}" not found.`)
      }

      // Validate value format for specific keys
      if (key.includes('users') || key === 'banned_keywords' || key === 'discord_webhook_urls' || key === 'discord_notification_types' || key === 'fcm_notification_types') {
        let parsed: any
        try {
          parsed = JSON.parse(value)
        } catch {
          return createErrorResponse(`Value for "${key}" must be valid JSON.`)
        }
        if ((key.includes('users') || key === 'discord_notification_types' || key === 'fcm_notification_types') && !Array.isArray(parsed)) {
          return createErrorResponse(`Value for "${key}" must be a JSON array.`)
        }
        const ROLE_LIST_KEYS = new Set(['owner_users', 'app_owner_users', 'super_admin_users', 'admin_users', 'moderator_users'])
        if (ROLE_LIST_KEYS.has(key)) {
          const normalizedKeys: string[] = []
          for (const entry of parsed) {
            const parsedId = parseProviderIdentity(entry)
            if (!parsedId) {
              return createErrorResponse(`All entries in "${key}" must be provider-qualified ("anilist:<id>", "mal:<id>", or "simkl:<id>").`)
            }
            normalizedKeys.push(parsedId.key)
          }
          if (key === 'owner_users') {
            if (normalizedKeys.length === 0) {
              return createErrorResponse('owner_users cannot be empty.')
            }
            const existingOwners: string[] = (() => {
              try { return JSON.parse(existingConfig.value || '[]').map((id: any) => String(id)) } catch { return [] }
            })()
            for (const existingOwnerId of existingOwners) {
              if (isProtectedOwnerIdentity(existingOwnerId)) {
                const parsedExisting = parseProviderIdentity(existingOwnerId)
                if (parsedExisting && !normalizedKeys.includes(parsedExisting.key)) {
                  return createErrorResponse('Cannot remove a protected global owner from owner_users.')
                }
              }
            }
          }
        }
      }

      // Update configuration
      const { error } = await supabase
        .from('config')
        .update({ 
          value: value,
          updated_at: new Date().toISOString()
        })
        .eq('key', key)

      if (error) throw error

      if (OWNER_ONLY_CONFIG_KEYS.has(key)) {
        await writeOwnershipAuditLog(supabase, {
          event_type: 'discord_config_update',
          actor_id: String(registration?.platform_user_id || moderatorId),
          actor_role: userRole,
          target_id: key,
          metadata: { source: 'discord', key, discord_moderator_id: moderatorId },
        })
      }

      const displayNewValue = key === 'discord_webhook_urls' ? '[REDACTED]' : value
      return createDiscordResponse(
        `⚙️ **Configuration Updated**\n\n` +
        `🔑 **Key:** ${key}\n` +
        `📝 **New Value:** ${displayNewValue}\n` +
        `🛡️ **Updated by:** <@${moderatorId}>\n` +
        `📅 **Time:** ${new Date().toLocaleString()}`
      )
    }

    return createErrorResponse('Action must be "view" or "update".')

  } catch (error: any) {
    console.error('Config command error:', error)
    return createErrorResponse(`Failed to manage configuration: ${error.message}`)
  }
}

// Handle user command
export async function handleUserCommand(supabase: any, options: any, userRole: string) {
  try {
    const targetUserId = options?.find((opt: any) => opt.name === 'user_id')?.value

    if (!targetUserId) {
      return createErrorResponse('user_id is required.')
    }

    // Get user information from comments (for comment stats)
    const { data: userComments } = await supabase
      .from('comments')
      .select('*')
      .eq('user_id', targetUserId)
      .order('created_at', { ascending: false })
      .limit(1)

    if (!userComments || userComments.length === 0) {
      return createErrorResponse('User not found in the system.')
    }

    const userComment = userComments[0]

    // Get user status from commentum_users (respects expiration)
    const { data: userStatusData } = await supabase
      .from('commentum_users')
      .select('commentum_client_type, commentum_user_banned, commentum_user_shadow_banned, commentum_user_muted_until, commentum_user_muted, commentum_user_warnings, commentum_user_banned_until, commentum_user_shadow_banned_until')
      .eq('commentum_user_id', targetUserId)
      .order('commentum_client_type')

    // Merge status across all platforms (show worst status)
    const now = new Date()
    const userStatus = userStatusData?.length ? {
      banned: userStatusData.some((u: any) => u.commentum_user_banned && (u.commentum_user_banned_until === null || new Date(u.commentum_user_banned_until) > now)),
      shadow_banned: userStatusData.some((u: any) => u.commentum_user_shadow_banned && (u.commentum_user_shadow_banned_until === null || new Date(u.commentum_user_shadow_banned_until) > now)),
      muted_until: userStatusData.find((u: any) => u.commentum_user_muted && (u.commentum_user_muted_until === null || new Date(u.commentum_user_muted_until) > now))?.commentum_user_muted_until || null,
      warnings: Math.max(...userStatusData.map((u: any) => u.commentum_user_warnings || 0)),
      banned_until: userStatusData.find((u: any) => u.commentum_user_banned && (u.commentum_user_banned_until === null || new Date(u.commentum_user_banned_until) > now))?.commentum_user_banned_until || null,
      shadow_banned_until: userStatusData.find((u: any) => u.commentum_user_shadow_banned && (u.commentum_user_shadow_banned_until === null || new Date(u.commentum_user_shadow_banned_until) > now))?.commentum_user_shadow_banned_until || null,
    } : null

    // Get user's Discord registration if exists
    const { data: discordRegistration } = await supabase
      .from('discord_users')
      .select('*')
      .eq('platform_user_id', targetUserId)
      .eq('is_active', true)
      .single()

    // Get all user comments for statistics
    const { data: allUserComments } = await supabase
      .from('comments')
      .select('id, upvotes, downvotes, report_count, deleted, created_at')
      .eq('user_id', targetUserId)

    return createUserEmbed(userComment, allUserComments || [], discordRegistration, userStatus)

  } catch (error: any) {
    console.error('User command error:', error)
    return createErrorResponse(`Failed to get user information: ${error.message}`)
  }
}

// Handle comment command
export async function handleCommentCommand(supabase: any, options: any, userRole: string) {
  try {
    const commentId = options?.find((opt: any) => opt.name === 'comment_id')?.value

    if (!commentId) {
      return createErrorResponse('comment_id is required.')
    }

    // Get comment information
    const { data: comment, error } = await supabase
      .from('comments')
      .select('*')
      .eq('id', commentId)
      .single()

    if (error || !comment) {
      return createErrorResponse('Comment not found.')
    }

    const isMod = ['moderator', 'admin', 'super_admin', 'app_owner', 'owner'].includes(userRole)
    return createCommentEmbed(comment, false, isMod)

  } catch (error: any) {
    console.error('Comment command error:', error)
    return createErrorResponse(`Failed to get comment information: ${error.message}`)
  }
}

// Handle report command
export async function handleReportCommand(supabase: any, reporterId: string, reporterName: string, options: any[], registration: any) {
  try {
    if (!registration) {
      return createErrorResponse('You must register with `/register` before reporting comments.')
    }

    const commentId = options?.find((opt: any) => opt.name === 'comment_id')?.value
    const reason = options?.find((opt: any) => opt.name === 'reason')?.value
    const notes = options?.find((opt: any) => opt.name === 'notes')?.value

    if (!commentId || !reason) {
      return createErrorResponse('comment_id and reason are required.')
    }

    const validReasons = ['spam', 'offensive', 'harassment', 'spoiler', 'nsfw', 'off_topic', 'other']
    if (!validReasons.includes(reason)) {
      return createErrorResponse(`Reason must be one of: ${validReasons.join(', ')}`)
    }

    // Get comment
    const { data: comment, error: fetchError } = await supabase
      .from('comments')
      .select('*')
      .eq('id', commentId)
      .single()

    if (fetchError || !comment) {
      return createErrorResponse('Comment not found.')
    }

    if (comment.deleted) {
      return createErrorResponse('Cannot report deleted comment.')
    }

    // Prevent self-reporting
    if (isSameProviderIdentity(comment.client_type, comment.user_id, registration?.platform_type || registration?.platform, registration?.platform_user_id)) {
      return createErrorResponse('Cannot report your own comment.')
    }

    // Parse existing reports
    const existingReports = JSON.parse(comment.reports || '[]')

    // Check if user already reported this comment
    const existingReport = existingReports.find((r: any) => r.reporter_id === registration.platform_user_id)
    if (existingReport) {
      return createErrorResponse('You have already reported this comment.')
    }

    // Create new report
    const newReport = {
      id: `report-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      reporter_id: registration.platform_user_id,
      reason,
      notes: notes || '',
      created_at: new Date().toISOString(),
      status: 'pending'
    }

    existingReports.push(newReport)

    // Update comment with new report
    const { error } = await supabase
      .from('comments')
      .update({
        reported: true,
        report_count: comment.report_count + 1,
        reports: JSON.stringify(existingReports),
        report_status: 'pending'
      })
      .eq('id', commentId)

    if (error) throw error

    return createDiscordResponse(
      `🚨 **Comment Reported**\n\n` +
      `💬 **Comment ID:** ${commentId}\n` +
      `👤 **Author:** ${comment.username} (${comment.user_id})\n` +
      `🚨 **Reported by:** <@${reporterId}>\n` +
      `📝 **Reason:** ${reason}\n` +
      `📋 **Notes:** ${notes || 'No notes provided'}\n` +
      `📅 **Time:** ${new Date().toLocaleString()}\n\n` +
      `✅ **Report submitted for moderation review**\n` +
      `📊 **Comment now has ${comment.report_count + 1} total reports**`
    )

  } catch (error: any) {
    console.error('Report command error:', error)
    return createErrorResponse(`Failed to report comment: ${error.message}`)
  }
}

// Helper function to remove a provider-qualified identity from all non-owner role configurations
async function removeFromAllRoles(supabase: any, provider: string, userId: string) {
  const identityKey = formatProviderIdentity(provider, userId)
  if (!identityKey) return
  const roleKeys = ['moderator_users', 'admin_users', 'super_admin_users', 'app_owner_users']

  for (const roleKey of roleKeys) {
    const { data: config } = await supabase
      .from('config')
      .select('value')
      .eq('key', roleKey)
      .single()

    if (config) {
      const users = JSON.parse(config.value)
      const filteredUsers = users.filter((entry: unknown) => parseProviderIdentity(entry)?.key !== identityKey)

      await supabase
        .from('config')
        .update({ value: JSON.stringify(filteredUsers) })
        .eq('key', roleKey)
    }
  }
}
