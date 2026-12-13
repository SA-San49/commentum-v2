import { HIKARU_APP_LABEL, HIKARU_WEB_REDIRECT_BASE } from './hikaruConfig.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7/denonext/supabase-js.mjs'
import { getLanguageName } from './translate.ts'

export interface DiscordNotificationData {
  type: 'comment_created' | 'comment_updated' | 'comment_deleted' | 'user_banned' | 'user_warned' | 'user_unwarned' | 'comment_pinned' | 'comment_unpinned' | 'comment_locked' | 'report_filed' | 'report_resolved' | 'report_dismissed' |
        'user_muted' | 'user_unmuted' | 'user_shadow_banned' | 'user_unshadow_banned' | 'comment_unlocked' | 'moderation_action' | 'config_updated' | 'system_enabled' | 'system_disabled' | 'user_unbanned' | 'bulk_action' | 'vote_cast' | 'vote_removed' | 'announcement_published';
  comment?: {
    id?: number | string;
    user_id?: string;
    username?: string;
    user_avatar?: string;
    client_type?: string;
    media_id?: string;
    media_type?: string;
    media_title?: string;
    content?: string;
    deleted?: boolean;
    deleted_by?: string;
    deleted_by_username?: string;
    user_banned?: boolean;
    user_muted_until?: string;
    user_warnings?: number;
    banned_by?: string;
    banned_by_username?: string;
    muted_by?: string;
    muted_by_username?: string;
    warned_by?: string;
    warned_by_username?: string;
    pinned?: boolean;
    locked?: boolean;
    url?: string;
    notes?: string;
    translated_content?: string;
    original_language?: string;
    parent_id?: number | string | null;
  };
  user?: {
    id: string;
    username?: string;
    avatar?: string;
    banned?: boolean;
    banned_by?: string;
    banned_by_username?: string;
    muted_until?: string;
    muted_by?: string;
    muted_by_username?: string;
    warned_by?: string;
    warned_by_username?: string;
    warnings?: number;
    notes?: string;
  };
  media?: {
    id?: string;
    type?: string;
    title?: string;
    year?: number;
    poster?: string;
    client_type?: string;
  };
  moderator?: {
    id?: string;
    username?: string;
    avatar?: string;
  };
  reason?: string;
  reportReason?: string;
  actionedBy?: string;
  metadata?: any;
  voteType?: 'upvote' | 'downvote';
  voteScore?: number;
  notes?: string;
  dantotsuSync?: {
    status?: 'synced' | 'dantotsu_origin' | 'hikaru_only' | 'anymex_only';
    dantotsuCommentId?: number | string;
  };
}

// ====================================
// DISCORD COMPONENTS V2 CONSTANTS
// ====================================

// Component types for Discord Components V2
const COMPONENT_TYPES = {
  ACTION_ROW: 1,
  BUTTON: 2,
  STRING_SELECT: 3,
  TEXT_DISPLAY: 10,
  SEPARATOR: 14,
  CONTAINER: 17,
} as const

// Button styles
const BUTTON_STYLES = {
  PRIMARY: 1,
  SECONDARY: 2,
  SUCCESS: 3,
  DANGER: 4,
  LINK: 5,
} as const

// Components V2 flag (must be set in message flags)
const IS_COMPONENTS_V2 = 32768

// ====================================
// COMPONENTS V2 BUILDERS
// ====================================

interface ButtonComponent {
  type: number
  style: number
  label: string
  custom_id?: string
  url?: string
  disabled?: boolean
  emoji?: { name: string }
}

interface ActionRowComponent {
  type: number
  components: ButtonComponent[]
}

interface TextDisplayComponent {
  type: number
  content: string
}

interface SeparatorComponent {
  type: number
  divider?: boolean
  spacing?: number
}

interface ContainerComponent {
  type: number
  accent_color?: number
  components: any[]
  spoiler?: boolean
}

// Build a button component
function buildButton(
  label: string, 
  style: number, 
  customId?: string, 
  url?: string, 
  emoji?: string,
  disabled: boolean = false
): ButtonComponent {
  const button: ButtonComponent = {
    type: COMPONENT_TYPES.BUTTON,
    style,
    label,
    disabled
  }
  
  if (customId) button.custom_id = customId
  if (url) button.url = url
  if (emoji) button.emoji = { name: emoji }
  
  return button
}

// Build an action row with buttons
function buildActionRow(buttons: ButtonComponent[]): ActionRowComponent {
  return {
    type: COMPONENT_TYPES.ACTION_ROW,
    components: buttons
  }
}

// Build a text display component (markdown supported)
function buildTextDisplay(content: string): TextDisplayComponent {
  return {
    type: COMPONENT_TYPES.TEXT_DISPLAY,
    content
  }
}

// Build a separator
function buildSeparator(divider: boolean = true, spacing: number = 1): SeparatorComponent {
  return {
    type: COMPONENT_TYPES.SEPARATOR,
    divider,
    spacing
  }
}

// Build a container with accent color
function buildContainer(components: any[], accentColor?: number): ContainerComponent {
  const container: ContainerComponent = {
    type: COMPONENT_TYPES.CONTAINER,
    components
  }
  
  if (accentColor !== undefined) {
    container.accent_color = accentColor
  }
  
  return container
}

// ====================================
// MODERATION BUTTON GENERATORS
// ====================================

interface ModerationButtons {
  commentButtonsRow?: ActionRowComponent
  userButtonRow?: ActionRowComponent
}

// Generate moderation buttons based on notification type
function generateModerationButtons(data: DiscordNotificationData): ModerationButtons {
  const buttons: ModerationButtons = {}
  
  // Comment action buttons
  if (data.comment?.id) {
    const commentId = data.comment.id
    const userId = data.comment.user_id || data.user?.id
    
    buttons.commentButtonsRow = buildActionRow([
      // Delete comment button
      buildButton('Delete', BUTTON_STYLES.DANGER, `mod_delete:${commentId}:${userId}`, undefined, '🗑️'),
      // View comment button (link to the comment if we have a URL)
      buildButton('View Context', BUTTON_STYLES.LINK, undefined, data.comment.url || `https://discord.com`, undefined),
    ])
  }
  
  // User action buttons (for moderation notifications)
  if (data.user?.id && ['report_filed', 'user_warned', 'comment_created'].includes(data.type)) {
    const userId = data.user.id
    
    buttons.userButtonRow = buildActionRow([
      buildButton('Warn', BUTTON_STYLES.SECONDARY, `mod_warn:${userId}`, undefined, '⚠️'),
      buildButton('Mute', BUTTON_STYLES.SECONDARY, `mod_mute:${userId}`, undefined, '🔇'),
      buildButton('Ban', BUTTON_STYLES.DANGER, `mod_ban:${userId}`, undefined, '🔨'),
    ])
  }
  
  return buttons
}

// Generate buttons for report notifications
function generateReportButtons(data: DiscordNotificationData): ActionRowComponent[] {
  const commentId = data.comment?.id
  const userId = data.comment?.user_id || data.user?.id
  
  const rows: ActionRowComponent[] = []
  
  // First row: Resolve/Dismiss report
  if (commentId) {
    rows.push(buildActionRow([
      buildButton('Approve Comment', BUTTON_STYLES.SUCCESS, `report_approve:${commentId}:${userId}`, undefined, '✅'),
      buildButton('Dismiss Report', BUTTON_STYLES.SECONDARY, `report_dismiss:${commentId}`, undefined, '❌'),
    ]))
    
    // Second row: Moderation actions
    rows.push(buildActionRow([
      buildButton('Delete & Warn', BUTTON_STYLES.DANGER, `mod_delete_warn:${commentId}:${userId}`, undefined, '🗑️⚠️'),
      buildButton('Delete & Ban', BUTTON_STYLES.DANGER, `mod_delete_ban:${commentId}:${userId}`, undefined, '🗑️🔨'),
    ]))
  }
  
  return rows
}

// ====================================
// DISCORD API HELPERS
// ====================================

// Bot API request helper
async function discordBotApi(
  endpoint: string, 
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET',
  body?: any,
  botToken?: string
): Promise<{ success: boolean; data?: any; error?: string }> {
  try {
    const token = botToken || Deno.env.get('DISCORD_BOT_TOKEN')
    
    if (!token) {
      return { success: false, error: 'Discord bot token not configured' }
    }
    
    const response = await fetch(`https://discord.com/api/v10${endpoint}`, {
      method,
      headers: {
        'Authorization': `Bot ${token}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined
    })
    
    if (!response.ok) {
      const errorText = await response.text()
      console.error(`Discord API error (${response.status}):`, errorText)
      return { success: false, error: errorText }
    }
    
    // Handle empty responses
    const responseText = await response.text()
    let data = null
    if (responseText && responseText.trim()) {
      try {
        data = JSON.parse(responseText)
      } catch {
        // Response wasn't JSON, that's okay
      }
    }
    
    return { success: true, data }
    
  } catch (error: any) {
    console.error('Discord API request failed:', error)
    return { success: false, error: error.message }
  }
}

// Send message to channel with Components V2
async function sendComponentsV2Message(
  channelId: string,
  components: any[],
  botToken?: string
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  const body = {
    flags: IS_COMPONENTS_V2,
    components
  }
  
  const result = await discordBotApi(
    `/channels/${channelId}/messages`,
    'POST',
    body,
    botToken
  )
  
  if (result.success && result.data?.id) {
    return { success: true, messageId: result.data.id }
  }
  
  return { success: false, error: result.error }
}

// ====================================
// NOTIFICATION QUEUE SYSTEM
// ====================================

// Background notification queue - stores notifications for async processing
let notificationQueue: DiscordNotificationData[] = []
let isProcessingQueue = false

// Add notification to background queue - NON-BLOCKING
export function queueDiscordNotification(data: DiscordNotificationData) {
  // Add to queue without waiting
  notificationQueue.push(data)
  
  // Start background processing if not already running
  if (!isProcessingQueue) {
    processNotificationQueue()
  }
  
  // Immediately return success - don't wait for Discord
  return { success: true, queued: true, message: 'Notification queued for background processing' }
}

// Legacy function for backward compatibility - now just queues the notification
export async function sendDiscordNotification(supabase: any, data: DiscordNotificationData) {
  // Just queue it and return immediately - don't block the main flow
  return queueDiscordNotification(data)
}

// Blocking version - waits for notification to be sent (use for important notifications)
export async function sendDiscordNotificationBlocking(supabase: any, data: DiscordNotificationData) {
  return await sendDiscordNotificationInternal(supabase, data)
}

// Background queue processor - runs independently
async function processNotificationQueue() {
  if (isProcessingQueue || notificationQueue.length === 0) {
    return
  }
  
  isProcessingQueue = true
  
  try {
    while (notificationQueue.length > 0) {
      const notification = notificationQueue.shift()
      if (notification) {
        // Process each notification without blocking the main flow
        processNotificationInBackground(notification).catch(error => {
          console.error('Background notification processing failed:', error)
        })
      }
    }
  } finally {
    isProcessingQueue = false
  }
}

// Individual notification processing - runs in background
async function processNotificationInBackground(data: DiscordNotificationData) {
  try {
    // Create a temporary Supabase client for background processing
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const supabase: any = createClient(supabaseUrl, supabaseServiceKey)
    
    await sendDiscordNotificationInternal(supabase, data)
  } catch (error: any) {
    console.error('Background notification error:', error)
  }
}

// ====================================
// CORE NOTIFICATION SENDING LOGIC
// ====================================

// Internal Discord notification implementation - uses Bot API with Components V2
async function sendDiscordNotificationInternal(supabase: any, data: DiscordNotificationData) {
  try {
    // Get bot token from environment variable
    const botToken = Deno.env.get('DISCORD_BOT_TOKEN')

    if (!botToken) {
      return { success: false, reason: 'Discord bot token not configured in DISCORD_BOT_TOKEN env' }
    }

    // Check if Discord notifications are enabled
    const { data: config } = await supabase
      .from('config')
      .select('value')
      .eq('key', 'discord_notifications_enabled')
      .single()

    if (!config || JSON.parse(config.value) !== true) {
      return { success: false, reason: 'Discord notifications disabled' }
    }

    // Determine which channel to send to based on notification type
    const channelType = getChannelForNotificationType(data.type)
    
    // Get ALL appropriate channel IDs from ALL active servers
    const channelConfigs = await getChannelConfigs(supabase, channelType)
    
    if (channelConfigs.length === 0) {
      return { success: false, reason: `No channel IDs configured for ${channelType} channel in any active server` }
    }

    // Check if this notification type is enabled
    const { data: typesConfig } = await supabase
      .from('config')
      .select('value')
      .eq('key', 'discord_notification_types')
      .single()

    const enabledTypes = typesConfig ? JSON.parse(typesConfig.value) : []
    if (!enabledTypes.includes(data.type)) {
      return { success: false, reason: 'Notification type disabled' }
    }

    // ── Enrich notification data: resolve "Unknown" user/media/comment info ──
    // When callers (e.g. Discord bot handlers, moderation edge functions) only
    // pass `user.id` or `comment.id` with partial data, we fetch the missing
    // data from the database so Discord messages never show "Unknown".
    try {
      // 1. Direct comment enrichment: fetch comment details if missing content or media
      if (data.comment?.id && (!data.comment.content || !data.comment.username || !data.comment.media_title)) {
        const { data: c } = await supabase
          .from('comments')
          .select('id, user_id, username, content, media_id, media_type, media_title, client_type, user_avatar')
          .eq('id', data.comment.id)
          .single()

        if (c) {
          data.comment.username = data.comment.username || c.username
          data.comment.content = data.comment.content || c.content
          data.comment.client_type = data.comment.client_type || c.client_type
          data.comment.media_id = data.comment.media_id || c.media_id
          data.comment.media_type = data.comment.media_type || c.media_type
          data.comment.media_title = data.comment.media_title || c.media_title
          data.comment.user_avatar = data.comment.user_avatar || c.user_avatar
        }
      }

      const needsUserEnrichment  = data.user?.id && !data.user.username
      const needsCommentEnrichment = data.user?.id && !data.comment && !data.media

      if (data.user && (needsUserEnrichment || needsCommentEnrichment)) {
        const { data: enrichedUsers } = await supabase
          .from('commentum_users')
          .select('commentum_username, commentum_user_avatar, commentum_user_notes, commentum_user_last_comment_id')
          .eq('commentum_user_id', data.user.id)
          .limit(1)

        if (enrichedUsers && enrichedUsers.length > 0) {
          const eu = enrichedUsers[0]

          // Fill in missing user fields
          if (needsUserEnrichment) {
            data.user.username = data.user.username || eu.commentum_username || undefined
            data.user.avatar  = data.user.avatar  || eu.commentum_user_avatar || undefined
            data.user.notes   = data.user.notes   || eu.commentum_user_notes || undefined
          }

          // If no comment/media was provided, try to use the user's last comment for context
          if (needsCommentEnrichment && eu.commentum_user_last_comment_id) {
            const { data: lastComment } = await supabase
              .from('comments')
              .select('id, content, media_id, media_type, media_title, client_type, username, user_id, user_avatar')
              .eq('id', eu.commentum_user_last_comment_id)
              .single()

            if (lastComment) {
              data.comment = {
                id: lastComment.id,
                user_id: lastComment.user_id,
                username: lastComment.username,
                user_avatar: lastComment.user_avatar,
                content: lastComment.content,
                client_type: lastComment.client_type,
                media_id: lastComment.media_id,
                media_type: lastComment.media_type,
                media_title: lastComment.media_title,
              }
            }
          }
        }
      }
      // Enrich Dantotsu sync status if comment ID is available and status not yet set
      if (!data.dantotsuSync && data.comment?.id) {
        const { data: danMap } = await supabase
          .from('dantotsu_id_mappings')
          .select('dantotsu_comment_id, origin')
          .eq('commentum_id', data.comment.id)
          .maybeSingle()

        if (danMap?.dantotsu_comment_id) {
          data.dantotsuSync = {
            status: danMap.origin === 'dantotsu' ? 'dantotsu_origin' : 'synced',
            dantotsuCommentId: danMap.dantotsu_comment_id,
          }
        } else {
          data.dantotsuSync = {
            status: 'hikaru_only',
          }
        }
      }
    } catch (enrichError) {
      // Enrichment is best-effort; never block a notification from sending
      console.error('Discord notification enrichment error:', enrichError)
    }

    // Build Components V2 message
    const components = createComponentsV2Message(data)

    // Log notification for tracking using comment ID if available
    let notificationId = null
    
    // For comment notifications, use comment ID; for others, create new record
    if (data.comment?.id) {
      notificationId = data.comment.id
    } else {
      const result = await supabase
        .from('discord_notifications')
        .insert({
          notification_type: data.type,
          target_id: data.comment?.id?.toString() || data.user?.id,
          target_type: data.comment ? 'comment' : data.user ? 'user' : 'unknown',
          comment_data: data.comment ? JSON.stringify(data.comment) : null,
          user_data: data.user ? JSON.stringify(data.user) : null,
          media_data: data.media ? JSON.stringify(data.media) : null,
          delivery_status: 'pending'
        })
        .select('id')
        .single()

      const newNotification = result.data
      if (newNotification) {
        notificationId = newNotification.id
      }
    }

    // Send to ALL configured channels
    const sendResults = []
    
    for (const channelConfig of channelConfigs) {
      const sendResult = await sendComponentsV2Message(
        channelConfig.channelId,
        components,
        botToken
      )
      
      sendResults.push({
        guildId: channelConfig.guildId,
        channelId: channelConfig.channelId,
        success: sendResult.success,
        messageId: sendResult.messageId,
        error: sendResult.error
      })

      // Update notification record with message ID for each server
      if (sendResult.success && sendResult.messageId && notificationId) {
        await supabase
          .from('discord_notifications')
          .upsert({
            id: notificationId,
            notification_type: data.type,
            target_id: data.comment?.id?.toString() || data.user?.id,
            target_type: data.comment ? 'comment' : data.user ? 'user' : 'unknown',
            comment_data: data.comment ? JSON.stringify(data.comment) : null,
            user_data: data.user ? JSON.stringify(data.user) : null,
            media_data: data.media ? JSON.stringify(data.media) : null,
            channel_id: channelConfig.channelId,
            guild_id: channelConfig.guildId,
            message_id: sendResult.messageId,
            delivery_status: 'sent',
            delivered_at: new Date().toISOString()
          }, {
            onConflict: 'id'
          })
      }
    }

    const successfulSends = sendResults.filter(r => r.success)
    const failedSends = sendResults.filter(r => !r.success)

    // Update notification record with overall status
    if (notificationId) {
      await supabase
        .from('discord_notifications')
        .update({
          delivery_status: failedSends.length === 0 ? 'sent' : 'partial',
          delivery_error: failedSends.length > 0 ? JSON.stringify(failedSends.map(f => f.error)) : null,
          delivered_at: failedSends.length === 0 ? new Date().toISOString() : null
        })
        .eq('id', notificationId)
    }

    return { 
      success: failedSends.length === 0, 
      channel: channelType,
      totalChannels: channelConfigs.length,
      successful: successfulSends.length,
      failed: failedSends.length,
      results: sendResults,
      notificationId 
    }

  } catch (error: any) {
    console.error('Error sending Discord notification:', error)
    return { success: false, reason: error.message }
  }
}

// Determine which channel a notification type should go to
function getChannelForNotificationType(notificationType: string): 'user_activity' | 'updates' | 'mods' {
  // Channel 1: User activity only (non-mod)
  const userActivityChannelTypes = [
    'comment_created',
    'comment_updated'
  ]
  
  // Channel 2: Updates + engagement (votes, announcements, pin/lock)
  const updatesChannelTypes = [
    'vote_cast',
    'vote_removed',
    'announcement_published',
    'comment_pinned',
    'comment_unpinned',
    'comment_locked',
    'comment_unlocked'
  ]
  
  // Channel 3: Moderation actions only
  const modsChannelTypes = [
    'comment_deleted',
    'report_filed',
    'report_resolved',
    'report_dismissed',
    'user_warned',
    'user_unwarned',
    'user_muted',
    'user_unmuted',
    'user_banned',
    'user_unbanned',
    'user_shadow_banned',
    'user_unshadow_banned'
  ]
  
  if (userActivityChannelTypes.includes(notificationType)) {
    return 'user_activity'
  } else if (updatesChannelTypes.includes(notificationType)) {
    return 'updates'
  } else if (modsChannelTypes.includes(notificationType)) {
    return 'mods'
  }
  
  // Default to mods channel for safety (if anything is forgotten)
  return 'mods'
}

// Get the channel IDs for a specific channel type from ALL active servers
async function getChannelConfigs(
  supabase: any, 
  channelType: 'user_activity' | 'updates' | 'mods'
): Promise<{ guildId: string; channelId: string }[]> {
  try {
    // Get ALL active server configurations
    const { data: serverConfigs } = await supabase
      .from('server_configs')
      .select('*')
      .eq('is_active', true)

    if (!serverConfigs || serverConfigs.length === 0) {
      console.error('No active server configurations found')
      return []
    }

    const channels: { guildId: string; channelId: string }[] = []

    // For each server, get the appropriate channel ID
    for (const serverConfig of serverConfigs) {
      let channelId: string | undefined
      
      switch (channelType) {
        case 'user_activity':
          channelId = serverConfig.user_activity_channel_id
          break
        case 'updates':
          channelId = serverConfig.updates_channel_id
          break
        case 'mods':
          channelId = serverConfig.moderation_channel_id
          break
      }

      if (channelId) {
        channels.push({
          guildId: serverConfig.guild_id,
          channelId
        })
      }
    }

    return channels
  } catch (error: any) {
    console.error('Error fetching channel IDs from server_configs:', error)
    return []
  }
}

// ====================================
// COMPONENTS V2 MESSAGE BUILDERS
// ====================================

// Create Components V2 message based on notification type
function createComponentsV2Message(data: DiscordNotificationData): any[] {
  const components: any[] = []

  // Build the container with content
  const containerContent = buildNotificationContent(data)

  // Add container with content
  components.push(containerContent)

  // Add separator
  components.push(buildSeparator(true, 1))
  
  // Add interactive buttons based on notification type
  const buttons = buildInteractiveButtons(data)
  if (buttons.length > 0) {
    components.push(...buttons)
  }
  
  return components
}

// Build notification content as Components V2 container
function buildNotificationContent(data: DiscordNotificationData): ContainerComponent {
  let accentColor: number | undefined
  let content: string = ''

  // Get data
  const authorName = data.comment?.username || data.user?.username || 'Unknown'
  const authorId = data.comment?.user_id || data.user?.id || ''
  const moderatorName = data.moderator?.username || 'Unknown'
  const moderatorId = data.moderator?.id || ''
  const commentId = data.comment?.id || ''
  const commentContent = data.comment?.content || ''
  const translatedContent = data.comment?.translated_content || null
  const originalLanguage = data.comment?.original_language || null

  // ── helpers ──────────────────────────────────────────────────────────────
  // Block section with a divider above it (MUST be defined before translationBlock)
  const section = (label: string, body: string) =>
    `**${label}**\n${'─'.repeat(32)}\n${body}`

  // Build translation block for Discord message
  // Shows original content with language label + English translation when available
  const translationBlock = (translatedContent && originalLanguage && originalLanguage !== 'en')
    ? `\n\n${section(`Translated (${getLanguageName(originalLanguage)} → English)`, translatedContent)}`
    : ''

  // Get notes from any source
  const notes = data.notes || data.comment?.notes || data.user?.notes || ''

  // Media fields - use comment fields first, fall back to media fields
  const mediaId = data.comment?.media_id || data.media?.id || 'Unknown'
  const clientType = data.comment?.client_type || data.media?.client_type || 'Unknown'
  const mediaType = data.comment?.media_type || data.media?.type || 'anime'
  const mediaTitle = data.comment?.media_title || data.media?.title || 'Unknown'

  // Clean media line: "Media Title  [media_id · client · type]"
  const mediaLine = `${mediaTitle}  \`[${mediaId} · ${clientType} · ${mediaType}]\``

  // Dantotsu sync line
  const dantotsuInfo = data.dantotsuSync
  let dantotsuLine = ''
  if (dantotsuInfo) {
    if (dantotsuInfo.status === 'dantotsu_origin') {
      dantotsuLine = `Dantotsu: Posted on Dantotsu (\`#${dantotsuInfo.dantotsuCommentId}\`)`
    } else if (dantotsuInfo.status === 'synced') {
      dantotsuLine = `Dantotsu: Synced (\`#${dantotsuInfo.dantotsuCommentId}\`)`
    } else if (dantotsuInfo.status === 'hikaru_only' || dantotsuInfo.status === 'anymex_only') {
      dantotsuLine = `Dantotsu: ${HIKARU_APP_LABEL} Only`
    }
  }

  const reason = data.reason || ''
  const reportReason = data.reportReason || ''
  const voteType = data.voteType === 'upvote' ? 'Upvote ▲' : 'Downvote ▼'
  const voterName = data.user?.username || 'Unknown'
  const voterId = data.user?.id || ''
  const reporterName = data.user?.username || 'Unknown'
  const reporterId = data.user?.id || ''
  const publisherName = data.moderator?.username || 'Unknown'
  const publisherId = data.moderator?.id || ''
  const duration = data.metadata?.duration || 'Not specified'
  const announcementTitle = data.reason || 'No Title'
  const announcementContent = data.comment?.content || ''

  // Build content based on event type
  switch (data.type) {

    // ═══════════════════════════════════════════════════════
    // COMMENT EVENTS
    // ═══════════════════════════════════════════════════════

    case 'comment_created':
      accentColor = 0x2ECC71 // Green
      content = `🆕  **New Comment**

Author: ${authorName}  \`${authorId}\`
Comment ID: \`${commentId}\`
${dantotsuLine ? `${dantotsuLine}\n` : ''}Media: ${mediaLine}

${section(originalLanguage && originalLanguage !== 'en' ? `Content (${getLanguageName(originalLanguage)})` : 'Content', commentContent)}${translationBlock}`
      break

    case 'comment_updated':
      accentColor = 0x9B59B6 // Purple
      content = `✏️  **Comment Edited**

Author: ${authorName}  \`${authorId}\`
Comment ID: \`${commentId}\`
${dantotsuLine ? `${dantotsuLine}\n` : ''}Media: ${mediaLine}

${section(originalLanguage && originalLanguage !== 'en' ? `Updated Content (${getLanguageName(originalLanguage)})` : 'Updated Content', commentContent)}${translationBlock}`
      break

    case 'comment_deleted': {
      accentColor = 0xE74C3C // Red
      const safeDeletedContent = commentContent ? `||${commentContent.trim()}||` : '*No content*'
      const safeTranslated = translatedContent ? `||${translatedContent.trim()}||` : ''
      const delTranslationBlock = (safeTranslated && originalLanguage && originalLanguage !== 'en')
        ? `\n\n${section(`Translated (${getLanguageName(originalLanguage)} → English)`, safeTranslated)}`
        : ''

      content = `🗑️  **Comment Deleted**

Actor: ${moderatorName}  \`${moderatorId}\`
Author: ${authorName}  \`${authorId}\`
Comment ID: \`${commentId}\`
${dantotsuLine ? `${dantotsuLine}\n` : ''}Media: ${mediaLine}

${section(originalLanguage && originalLanguage !== 'en' ? `Deleted Content (${getLanguageName(originalLanguage)})` : 'Deleted Content', safeDeletedContent)}${delTranslationBlock}

${section('Reason', reason || 'No reason specified')}`
      break
    }

    case 'comment_pinned':
      accentColor = 0x00BFFF // Sky Blue
      content = `📌  **Comment Pinned**

Actor: ${moderatorName}  \`${moderatorId}\`
Author: ${authorName}  \`${authorId}\`
Comment ID: \`${commentId}\`
${dantotsuLine ? `${dantotsuLine}\n` : ''}Media: ${mediaLine}

${section(originalLanguage && originalLanguage !== 'en' ? `Comment (${getLanguageName(originalLanguage)})` : 'Comment', commentContent)}${translationBlock}`
      break

    case 'comment_unpinned':
      accentColor = 0x00BFFF // Sky Blue
      content = `📍  **Comment Unpinned**

Actor: ${moderatorName}  \`${moderatorId}\`
Author: ${authorName}  \`${authorId}\`
Comment ID: \`${commentId}\`
${dantotsuLine ? `${dantotsuLine}\n` : ''}Media: ${mediaLine}

${section(originalLanguage && originalLanguage !== 'en' ? `Comment (${getLanguageName(originalLanguage)})` : 'Comment', commentContent)}${translationBlock}`
      break

    case 'comment_locked':
      accentColor = 0x8B4513 // Brown
      content = `🔒  **Thread Locked**

Actor: ${moderatorName}  \`${moderatorId}\`
Author: ${authorName}  \`${authorId}\`
Comment ID: \`${commentId}\`
${dantotsuLine ? `${dantotsuLine}\n` : ''}Media: ${mediaLine}

${section(originalLanguage && originalLanguage !== 'en' ? `Comment (${getLanguageName(originalLanguage)})` : 'Comment', commentContent)}${translationBlock}`
      break

    case 'comment_unlocked':
      accentColor = 0x2ECC71 // Green
      content = `🔓  **Thread Unlocked**

Actor: ${moderatorName}  \`${moderatorId}\`
Author: ${authorName}  \`${authorId}\`
Comment ID: \`${commentId}\`
${dantotsuLine ? `${dantotsuLine}\n` : ''}Media: ${mediaLine}

${section(originalLanguage && originalLanguage !== 'en' ? `Comment (${getLanguageName(originalLanguage)})` : 'Comment', commentContent)}${translationBlock}`
      break

    // ═══════════════════════════════════════════════════════
    // REPORT EVENTS
    // ═══════════════════════════════════════════════════════

    case 'report_filed':
      accentColor = 0xFF8C00 // Orange
      content = `🚨  **Report Filed**

Reporter: ${reporterName}  \`${reporterId}\`
Reported: ${authorName}  \`${authorId}\`
Comment ID: \`${commentId}\`
${dantotsuLine ? `${dantotsuLine}\n` : ''}Media: ${mediaLine}

${section(originalLanguage && originalLanguage !== 'en' ? `Reported Comment (${getLanguageName(originalLanguage)})` : 'Reported Comment', commentContent)}${translationBlock}

${section('Report Reason', reportReason)}${notes ? `\n\n${section('Notes', notes)}` : ''}`
      break

    case 'report_resolved':
      accentColor = 0x00FA9A // Spring Green
      content = `✅  **Report Resolved**

Actor: ${moderatorName}  \`${moderatorId}\`
Reported: ${authorName}  \`${authorId}\`
Comment ID: \`${commentId}\`
${dantotsuLine ? `${dantotsuLine}\n` : ''}Media: ${mediaLine}

${section(originalLanguage && originalLanguage !== 'en' ? `Comment (${getLanguageName(originalLanguage)})` : 'Comment', commentContent)}${translationBlock}`
      break

    case 'report_dismissed':
      accentColor = 0xDC143C // Crimson
      content = `❌  **Report Dismissed**

Actor: ${moderatorName}  \`${moderatorId}\`
Reported: ${authorName}  \`${authorId}\`
Comment ID: \`${commentId}\`
${dantotsuLine ? `${dantotsuLine}\n` : ''}Media: ${mediaLine}

${section(originalLanguage && originalLanguage !== 'en' ? `Comment (${getLanguageName(originalLanguage)})` : 'Comment', commentContent)}${translationBlock}`
      break

    // ═══════════════════════════════════════════════════════
    // USER MODERATION EVENTS
    // ═══════════════════════════════════════════════════════

    case 'user_warned': {
      accentColor = 0xFFD700 // Gold
      const warnCommentId = data.comment?.id || ''
      const warnCommentContent = data.comment?.content || ''
      const warnMediaId = data.comment?.media_id || 'Unknown'
      const warnClientType = data.comment?.client_type || 'Unknown'
      const warnMediaType = data.comment?.media_type || 'anime'
      const warnMediaTitle = data.comment?.media_title || 'Unknown'
      const warnMediaLine = `${warnMediaTitle}  \`[${warnMediaId} · ${warnClientType} · ${warnMediaType}]\``

      content = `⚠️  **Warning Issued**

Actor: ${moderatorName}  \`${moderatorId}\`
User: ${authorName}  \`${authorId}\`
Comment ID: \`${warnCommentId}\`
${dantotsuLine ? `${dantotsuLine}\n` : ''}Media: ${warnMediaLine}

${section('Comment', warnCommentContent)}

${section('Reason', reason)}${notes ? `\n\n${section('User Notes', notes)}` : ''}`
      break
    }

    case 'user_muted': {
      accentColor = 0x808080 // Gray
      const hasMuteComment = !!(commentId && commentContent)
      const muteCommentBlock = hasMuteComment
        ? `Comment ID  — \`${commentId}\`\n${dantotsuLine ? `${dantotsuLine}\n` : ''}Media       — ${mediaLine}\n\n${section('Comment', commentContent)}\n\n`
        : ''

      content = `🔇  **User Muted**

Actor: ${moderatorName}  \`${moderatorId}\`
User: ${authorName}  \`${authorId}\`
Duration: ${duration}

${muteCommentBlock}${section('Reason', reason)}${notes ? `\n\n${section('User Notes', notes)}` : ''}`
      break
    }

    case 'user_unwarned': {
      accentColor = 0x2ECC71 // Green
      const unwarnNotes = data.notes || data.user?.notes || ''
      content = `✅  **Warning Removed**

Actor: ${moderatorName}  \`${moderatorId}\`
User: ${authorName}  \`${authorId}\`

${section('Reason', reason)}${unwarnNotes ? `\n\n${section('User Notes', unwarnNotes)}` : ''}`
      break
    }

    case 'user_unmuted':
      accentColor = 0x2ECC71 // Green
      content = `🔊  **User Unmuted**

Actor: ${moderatorName}  \`${moderatorId}\`
User: ${authorName}  \`${authorId}\``
      break

    case 'user_unshadow_banned':
      accentColor = 0x2ECC71 // Green
      content = `🌟  **Shadow Ban Removed**

Actor: ${moderatorName}  \`${moderatorId}\`
User: ${authorName}  \`${authorId}\`

${section('Reason', reason)}`
      break

    case 'user_banned': {
      accentColor = 0x8B0000 // Dark Red
      const hasBanComment = !!(commentId && commentContent)
      const banCommentBlock = hasBanComment
        ? `Comment ID  — \`${commentId}\`\n${dantotsuLine ? `${dantotsuLine}\n` : ''}Media       — ${mediaLine}\n\n${section('Comment', commentContent)}\n\n`
        : ''

      content = `⛔  **User Banned**

Actor: ${moderatorName}  \`${moderatorId}\`
User: ${authorName}  \`${authorId}\`
Duration: ${duration}

${banCommentBlock}${section('Reason', reason)}${notes ? `\n\n${section('User Notes', notes)}` : ''}`
      break
    }

    case 'user_unbanned':
      accentColor = 0x2ECC71 // Green
      content = `♻️  **User Unbanned**

Actor: ${moderatorName}  \`${moderatorId}\`
User: ${authorName}  \`${authorId}\``
      break

    case 'user_shadow_banned':
      accentColor = 0x4B0082 // Indigo
      content = `👻  **User Shadow Banned**

Actor: ${moderatorName}  \`${moderatorId}\`
User: ${authorName}  \`${authorId}\`

${section('Reason', reason)}${notes ? `\n\n${section('User Notes', notes)}` : ''}`
      break

    // ═══════════════════════════════════════════════════════
    // VOTE EVENTS
    // ═══════════════════════════════════════════════════════

    case 'vote_cast':
      accentColor = 0xFFA500 // Orange
      content = `👍  **Vote Cast**

Voter: ${voterName}  \`${voterId}\`
Author: ${authorName}  \`${authorId}\`
Comment ID: \`${commentId}\`
Vote: ${voteType}
${dantotsuLine ? `${dantotsuLine}\n` : ''}Media: ${mediaLine}

${section(originalLanguage && originalLanguage !== 'en' ? `Comment (${getLanguageName(originalLanguage)})` : 'Comment', commentContent)}${translationBlock}`
      break

    case 'vote_removed':
      accentColor = 0xFFA500 // Orange
      content = `➖  **Vote Removed**

Voter: ${voterName}  \`${voterId}\`
Author: ${authorName}  \`${authorId}\`
Comment ID: \`${commentId}\`
${dantotsuLine ? `${dantotsuLine}\n` : ''}Media: ${mediaLine}

${section(originalLanguage && originalLanguage !== 'en' ? `Comment (${getLanguageName(originalLanguage)})` : 'Comment', commentContent)}${translationBlock}`
      break

    // ═══════════════════════════════════════════════════════
    // ANNOUNCEMENT
    // ═══════════════════════════════════════════════════════

    case 'announcement_published':
      accentColor = 0x5865F2 // Blurple
      content = `📢  **Announcement Published**

Publisher: ${publisherName}  \`${publisherId}\`

${section('Title', announcementTitle)}

${section('Content', announcementContent)}`
      break

    // ═══════════════════════════════════════════════════════
    // FALLBACK
    // ═══════════════════════════════════════════════════════

    default:
      accentColor = 0x808080 // Gray
      content = `⚙️  **System Event**

Event       — \`${data.type}\``
  }

  return buildContainer([buildTextDisplay(content)], accentColor)
}

// Build View URL for View button when DISCORD_DEEP_LINK_REDIRECT_URL is configured.
// Discord link buttons require https:// and reject custom app schemes directly.
function buildDeepLinkUrl(data: DiscordNotificationData): string | null {
  if (!HIKARU_WEB_REDIRECT_BASE || !HIKARU_WEB_REDIRECT_BASE.startsWith('https://')) {
    return null
  }
  const clientType = data.comment?.client_type || data.media?.client_type || 'anilist'
  const mediaType  = data.comment?.media_type  || data.media?.type        || 'anime'
  const mediaId    = data.comment?.media_id    || data.media?.id          || ''
  return `${HIKARU_WEB_REDIRECT_BASE}?source=${encodeURIComponent(clientType)}&type=${encodeURIComponent(mediaType)}&id=${encodeURIComponent(mediaId)}`
}

// Build interactive buttons based on notification type
function buildInteractiveButtons(data: DiscordNotificationData): ActionRowComponent[] {
  const rows: ActionRowComponent[] = []
  
  // Generate deep link URL for View button
  const deepLinkUrl = buildDeepLinkUrl(data)
  
  switch (data.type) {
    case 'comment_created':
    case 'comment_updated':
      // Comment notifications: Delete and View buttons
      if (data.comment?.id) {
        const isDeleted = data.comment?.deleted === true
        const deletedBy = data.comment?.deleted_by_username || data.comment?.deleted_by || null
        
        const commentRow = [
          buildButton(
            isDeleted ? `Already deleted by ${deletedBy || 'Unknown'}` : 'Delete', 
            BUTTON_STYLES.DANGER, 
            isDeleted ? undefined : `mod_delete:${data.comment.id}:${data.comment.user_id}`, 
            undefined, 
            '🗑️',
            isDeleted
          ),
        ]
        if (deepLinkUrl) {
          commentRow.push(buildButton('View', BUTTON_STYLES.LINK, undefined, deepLinkUrl, '👁️'))
        }
        rows.push(buildActionRow(commentRow))
        
        // User action buttons - check user status
        // Note: user_banned/user_muted_until/user_warnings are no longer on comments table,
        // these should be passed via data.user from commentum_users
        if (data.comment?.user_id) {
          const isBanned = data.user?.banned === true || data.comment?.user_banned === true
          const isMuted = (data.user?.muted_until && new Date(data.user.muted_until) > new Date()) || (data.comment?.user_muted_until && new Date(data.comment.user_muted_until) > new Date())
          const warningCount = data.user?.warnings || data.comment?.user_warnings || 0
          const bannedBy = data.user?.banned_by_username || data.user?.banned_by || data.comment?.banned_by_username || data.comment?.banned_by || null
          const mutedBy = data.user?.muted_by_username || data.user?.muted_by || data.comment?.muted_by_username || data.comment?.muted_by || null
          const warnedBy = data.user?.warned_by_username || data.user?.warned_by || data.comment?.warned_by_username || data.comment?.warned_by || null
          
          rows.push(buildActionRow([
            buildButton(
              warningCount > 0 ? `Already warned by ${warnedBy || 'Mod'} (${warningCount}x)` : 'Warn User', 
              BUTTON_STYLES.SECONDARY, 
              warningCount > 0 ? undefined : `mod_warn:${data.comment.user_id}`, 
              undefined, 
              '⚠️',
              warningCount > 0
            ),
            buildButton(
              isMuted ? `Already muted by ${mutedBy || 'Mod'}` : 'Mute User', 
              BUTTON_STYLES.SECONDARY, 
              isMuted ? undefined : `mod_mute:${data.comment.user_id}`, 
              undefined, 
              '🔇',
              Boolean(isMuted)
            ),
          ]))
          
          // Add ban button in a separate row if not already banned
          rows.push(buildActionRow([
            buildButton(
              isBanned ? `Already banned by ${bannedBy || 'Mod'}` : 'Ban User', 
              BUTTON_STYLES.DANGER, 
              isBanned ? undefined : `mod_ban:${data.comment.user_id}`, 
              undefined, 
              '🔨',
              isBanned
            ),
          ]))
        }
      }
      break
      
    case 'report_filed':
      // Report notifications: Quick action buttons
      if (data.comment?.id) {
        const userId = data.comment.user_id || data.user?.id
        const isDeleted = data.comment?.deleted === true
        const isBanned = data.user?.banned === true || data.comment?.user_banned === true
        const deletedBy = data.comment?.deleted_by_username || data.comment?.deleted_by || null
        const bannedBy = data.user?.banned_by_username || data.user?.banned_by || data.comment?.banned_by_username || data.comment?.banned_by || null
        const warnedBy = data.user?.warned_by_username || data.user?.warned_by || data.comment?.warned_by_username || data.comment?.warned_by || null
        const warningCount = data.user?.warnings || data.comment?.user_warnings || 0
        
        const reportRow = [
          buildButton('Approve', BUTTON_STYLES.SUCCESS, `report_approve:${data.comment.id}:${userId}`, undefined, '✅'),
          buildButton('Dismiss', BUTTON_STYLES.SECONDARY, `report_dismiss:${data.comment.id}`, undefined, '❌'),
        ]
        if (deepLinkUrl) {
          reportRow.push(buildButton('View', BUTTON_STYLES.LINK, undefined, deepLinkUrl, '👁️'))
        }
        rows.push(buildActionRow(reportRow))
        rows.push(buildActionRow([
          buildButton(
            isDeleted ? `Deleted by ${deletedBy || 'Mod'}` : 'Delete & Warn', 
            BUTTON_STYLES.DANGER, 
            isDeleted ? undefined : `mod_del_warn:${data.comment.id}:${userId}`, 
            undefined, 
            '⚠️',
            isDeleted
          ),
          buildButton(
            (isDeleted && isBanned) ? `Already handled` : 'Delete & Ban', 
            BUTTON_STYLES.DANGER, 
            (isDeleted || isBanned) ? undefined : `mod_del_ban:${data.comment.id}:${userId}`, 
            undefined, 
            '🔨',
            isDeleted || isBanned
          ),
        ]))
      }
      break
      
    case 'user_warned':
    case 'user_muted':
      // User moderation: Additional actions
      if (data.user?.id) {
        const isBanned = data.user?.banned === true
        const bannedBy = data.user?.banned_by_username || data.user?.banned_by || null
        
        rows.push(buildActionRow([
          buildButton(
            isBanned ? `Already banned by ${bannedBy || 'Mod'}` : 'Ban User', 
            BUTTON_STYLES.DANGER, 
            isBanned ? undefined : `mod_ban:${data.user.id}`, 
            undefined, 
            '🔨',
            isBanned
          ),
          buildButton('View History', BUTTON_STYLES.SECONDARY, `mod_history:${data.user.id}`, undefined, '📋'),
        ]))
      }
      break
      
    case 'user_unwarned':
    case 'user_unmuted':
    case 'user_unbanned':
    case 'user_unshadow_banned':
      // Reverse moderation actions: Show re-apply buttons
      if (data.user?.id) {
        const reActionMap: Record<string, { label: string; emoji: string; customId: string }> = {
          'user_unwarned': { label: 'Re-warn', emoji: '⚠️', customId: `mod_warn:${data.user.id}` },
          'user_unmuted': { label: 'Re-mute', emoji: '🔇', customId: `mod_mute:${data.user.id}` },
          'user_unbanned': { label: 'Re-ban', emoji: '🔨', customId: `mod_ban:${data.user.id}` },
          'user_unshadow_banned': { label: 'Re-shadowban', emoji: '👻', customId: `mod_ban:${data.user.id}` },
        }
        const reAction = reActionMap[data.type]
        if (reAction) {
          rows.push(buildActionRow([
            buildButton(reAction.label, BUTTON_STYLES.SECONDARY, reAction.customId, undefined, reAction.emoji),
            buildButton('View History', BUTTON_STYLES.SECONDARY, `mod_history:${data.user.id}`, undefined, '📋'),
          ]))
        }
      }
      break
      
    case 'comment_pinned':
    case 'comment_locked':
      // Pin/Lock: Unpin/Unlock buttons
      if (data.comment?.id) {
        if (data.type === 'comment_pinned') {
          const pinRow = [buildButton('Unpin', BUTTON_STYLES.SECONDARY, `mod_unpin:${data.comment.id}`, undefined, '📍')]
          if (deepLinkUrl) pinRow.push(buildButton('View', BUTTON_STYLES.LINK, undefined, deepLinkUrl, '👁️'))
          rows.push(buildActionRow(pinRow))
        } else {
          const unlockRow = [buildButton('Unlock', BUTTON_STYLES.SUCCESS, `mod_unlock:${data.comment.id}`, undefined, '🔓')]
          if (deepLinkUrl) unlockRow.push(buildButton('View', BUTTON_STYLES.LINK, undefined, deepLinkUrl, '👁️'))
          rows.push(buildActionRow(unlockRow))
        }
      }
      break
      
    default:
      // No buttons for other notification types
      break
  }
  
  return rows
}
