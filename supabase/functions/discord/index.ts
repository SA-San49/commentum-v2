import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7/denonext/supabase-js.mjs'
import { verifySignature } from './utils.ts'
import { routeInteraction } from './router.ts'
import { NOTIFICATION_TYPE_CHOICES } from './handlers/notifications.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

serve(async (req) => {
  // Handle CORS
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    // Verify Discord signature first (required for ALL requests including ping)
    const signature = req.headers.get('x-signature-ed25519')
    const timestamp = req.headers.get('x-signature-timestamp')

    if (!signature || !timestamp) {
      return new Response('Missing signature headers', { status: 401 })
    }

    const body = await req.text()
    const isValidSignature = await verifySignature(body, signature, timestamp)

    if (!isValidSignature) {
      return new Response('Invalid signature', { status: 401 })
    }

    const interaction = JSON.parse(body)

    // Handle Discord verification ping BEFORE anything else
    if (interaction.type === 1) {
      return new Response(
        JSON.stringify({ type: 1 }),
        {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        }
      )
    }

    // Initialize Supabase client
    const supabase: any = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    // Check if this is a global command sync request
    if (interaction.action === 'sync_global_commands' || interaction.action === 'sync_commands') {
      console.log('🌍 Handling global command sync request')
      return await handleGlobalCommandSync()
    }

    // Route interaction to appropriate handler
    return await routeInteraction(supabase, interaction)

  } catch (error) {
    console.error('Discord bot error:', error)
    return new Response(
      JSON.stringify({ 
        type: 4,
        data: {
          content: '❌ An error occurred while processing your command.',
          flags: 64
        }
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    )
  }
})

// Auto-sync slash commands on cold start so every deploy publishes the
// latest schema (new commands, new choices). Without this, schema edits
// sit in the repo while Discord keeps serving the stale registration —
// there is no other automatic trigger. Fire-and-forget: sync failures
// must never break boot. Set DISCORD_COMMAND_SYNC_ON_BOOT=false to skip.
try {
  if (Deno.env.get('DISCORD_COMMAND_SYNC_ON_BOOT') !== 'false') {
    handleGlobalCommandSync()
      .then(async (res) => {
        if (!res.ok) {
          console.error('Boot command sync failed:', await res.text())
        }
      })
      .catch((e) => console.error('Boot command sync failed:', e))
  }
} catch (e) {
  console.error('Boot command sync setup failed:', e)
}

// Global Command Sync Function
async function handleGlobalCommandSync(): Promise<Response> {
  const DISCORD_API_BASE = 'https://discord.com/api/v10'
  const DISCORD_BOT_TOKEN = Deno.env.get('DISCORD_BOT_TOKEN')
  const DISCORD_CLIENT_ID = Deno.env.get('DISCORD_CLIENT_ID')

  if (!DISCORD_BOT_TOKEN || !DISCORD_CLIENT_ID) {
    return new Response(
      JSON.stringify({ 
        error: 'Missing DISCORD_BOT_TOKEN or DISCORD_CLIENT_ID environment variables' 
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    )
  }

  const PLATFORM_CHOICES = [
    { name: 'AniList', value: 'anilist' },
    { name: 'MyAnimeList', value: 'myanimelist' },
    { name: 'SIMKL', value: 'simkl' }
  ]

  // Define all global slash commands
  const globalCommands = [
    {
      name: 'register',
      description: 'Register your platform account with Commentum',
      options: [
        {
          name: 'platform',
          description: 'Choose your platform',
          type: 3,
          required: true,
          choices: [
            { name: 'AniList', value: 'anilist' },
            { name: 'MyAnimeList', value: 'myanimelist' },
            { name: 'SIMKL', value: 'simkl' }
          ]
        },
        {
          name: 'user_id',
          description: 'Your platform user ID',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'server',
          description: 'Server name to register with',
          type: 3,
          required: true
        }
      ]
    },
    {
      name: 'report',
      description: 'Report a comment for moderation',
      options: [
        {
          name: 'comment_id',
          description: 'Comment ID to report',
          type: 4,
          required: true
        },
        {
          name: 'reason',
          description: 'Report reason',
          type: 3,
          required: true,
          choices: [
            { name: 'Spam', value: 'spam' },
            { name: 'Offensive', value: 'offensive' },
            { name: 'Harassment', value: 'harassment' },
            { name: 'Spoiler', value: 'spoiler' },
            { name: 'NSFW', value: 'nsfw' },
            { name: 'Off Topic', value: 'off_topic' },
            { name: 'Other', value: 'other' }
          ]
        },
        {
          name: 'notes',
          description: 'Additional notes',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'user',
      description: 'Full user profile (moderation details are staff only)',
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID or username',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'section',
          description: 'Which part to show (default: everything)',
          type: 3,
          required: false,
          choices: [
            { name: 'Everything (default)', value: 'all' },
            { name: 'Overview', value: 'overview' },
            { name: 'Moderation (staff)', value: 'moderation' },
            { name: 'Points', value: 'points' },
            { name: 'Customization', value: 'customization' },
            { name: 'Linked accounts', value: 'linked' }
          ]
        },
        { name: 'platform', description: 'Only if the ID exists on several platforms', type: 3, required: false, choices: PLATFORM_CHOICES }
      ]
    },
    {
      name: 'comment',
      description: 'Get detailed comment information',
      options: [
        {
          name: 'comment_id',
          description: 'Comment ID to lookup',
          type: 4,
          required: true
        }
      ]
    },
    {
      name: 'stats',
      description: 'View system statistics'
    },
    {
      name: 'help',
      description: 'Show help information based on your role'
    },
    {
      name: 'warn',
      description: 'Warn a user',
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID to warn',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'reason',
          description: 'Reason for warning',
          type: 3,
          required: true
        }
      ]
    },
    {
      name: 'unwarn',
      description: 'Remove warning from user',
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID to unwarn',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'reason',
          description: 'Reason for removing warning',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'mute',
      description: 'Mute a user for specified duration',
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID to mute',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'reason',
          description: 'Reason for muting',
          type: 3,
          required: true
        },
        {
          name: 'duration',
          description: 'Duration in hours (default: 24)',
          type: 4,
          required: false
        }
      ]
    },
    {
      name: 'unmute',
      description: 'Remove mute from a user',
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID to unmute',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'reason',
          description: 'Reason for unmuting',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'pin',
      description: 'Pin a comment to highlight it',
      options: [
        {
          name: 'comment_id',
          description: 'Comment ID to pin',
          type: 4,
          required: true
        },
        {
          name: 'reason',
          description: 'Reason for pinning',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'unpin',
      description: 'Unpin a comment',
      options: [
        {
          name: 'comment_id',
          description: 'Comment ID to unpin',
          type: 4,
          required: true
        },
        {
          name: 'reason',
          description: 'Reason for unpinning',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'lock',
      description: 'Lock a comment thread to prevent replies',
      options: [
        {
          name: 'comment_id',
          description: 'Comment ID to lock',
          type: 4,
          required: true
        },
        {
          name: 'reason',
          description: 'Reason for locking',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'unlock',
      description: 'Unlock a comment thread',
      options: [
        {
          name: 'comment_id',
          description: 'Comment ID to unlock',
          type: 4,
          required: true
        },
        {
          name: 'reason',
          description: 'Reason for unlocking',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'resolve',
      description: 'Resolve a reported comment',
      options: [
        {
          name: 'comment_id',
          description: 'Comment ID with report',
          type: 4,
          required: true
        },
        {
          name: 'reporter_id',
          description: 'Reporter user ID',
          type: 3,
          required: true
        },
        {
          name: 'resolution',
          description: 'Resolution type',
          type: 3,
          required: true,
          choices: [
            { name: 'Resolved', value: 'resolved' },
            { name: 'Dismissed', value: 'dismissed' }
          ]
        },
        {
          name: 'notes',
          description: 'Review notes',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'queue',
      description: 'View moderation queue of pending reports',
      options: [
        { name: 'page', description: 'Page number', type: 4, required: false, min_value: 1 }
      ]
    },
    {
      name: 'points_give',
      description: 'Give points to a user',
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'amount',
          description: 'Whole number of points (1 - 10,000,000)',
          type: 4,
          required: true,
          min_value: 1,
          max_value: 10000000
        },
        {
          name: 'reason',
          description: 'Reason (shown in the audit log)',
          type: 3,
          required: true
        },
        {
          name: 'platform',
          description: 'Only needed if the ID exists on several platforms',
          type: 3,
          required: false,
          choices: [
            { name: 'AniList', value: 'anilist' },
            { name: 'MyAnimeList', value: 'myanimelist' },
            { name: 'SIMKL', value: 'simkl' }
          ]
        }
      ]
    },
    {
      name: 'points_deduct',
      description: 'Deduct points from a user (can go below zero)',
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'amount',
          description: 'Whole number of points (1 - 10,000,000)',
          type: 4,
          required: true,
          min_value: 1,
          max_value: 10000000
        },
        {
          name: 'reason',
          description: 'Reason (shown in the audit log)',
          type: 3,
          required: true
        },
        {
          name: 'platform',
          description: 'Only needed if the ID exists on several platforms',
          type: 3,
          required: false,
          choices: [
            { name: 'AniList', value: 'anilist' },
            { name: 'MyAnimeList', value: 'myanimelist' },
            { name: 'SIMKL', value: 'simkl' }
          ]
        }
      ]
    },
    {
      name: 'points_check',
      description: "Show a user's points and recent adjustments",
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'platform',
          description: 'Only needed if the ID exists on several platforms',
          type: 3,
          required: false,
          choices: [
            { name: 'AniList', value: 'anilist' },
            { name: 'MyAnimeList', value: 'myanimelist' },
            { name: 'SIMKL', value: 'simkl' }
          ]
        }
      ]
    },
    {
      name: 'points_undo',
      description: 'Undo a points adjustment (ID from /points_check)',
      options: [
        {
          name: 'adjustment_id',
          description: 'Adjustment UUID',
          type: 3,
          required: true
        }
      ]
    },
    {
      name: 'delete',
      description: 'Delete a comment',
      options: [
        {
          name: 'comment_id',
          description: 'Comment ID to delete',
          type: 4,
          required: true
        }
      ]
    },
    {
      name: 'search_comments',
      description: 'Search comments with wildcards, user/media autocomplete, and delete buttons',
      options: [
        {
          name: 'query',
          description: 'Search text inside comments',
          type: 3,
          required: false
        },
        {
          name: 'match_type',
          description: 'Match type (contains, exact, prefix, suffix, regex)',
          type: 3,
          required: false,
          choices: [
            { name: 'Contains (Wildcard %text%)', value: 'contains' },
            { name: 'Exact Match ("text")', value: 'exact' },
            { name: 'Prefix / Starts With (text%)', value: 'prefix' },
            { name: 'Suffix / Ends With (%text)', value: 'suffix' },
            { name: 'Regex (~* pattern)', value: 'regex' }
          ]
        },
        {
          name: 'user',
          description: 'Search by user (type username or ID for live autocomplete)',
          type: 3,
          required: false,
          autocomplete: true
        },
        {
          name: 'media',
          description: 'Filter by media (type title or ID for live autocomplete)',
          type: 3,
          required: false,
          autocomplete: true
        },
        {
          name: 'platform',
          description: 'Filter by platform',
          type: 3,
          required: false,
          choices: [
            { name: 'All Platforms', value: 'all' },
            { name: 'AniList', value: 'anilist' },
            { name: 'MyAnimeList', value: 'myanimelist' },
            { name: 'SIMKL', value: 'simkl' },
            { name: 'Other', value: 'other' }
          ]
        },
        {
          name: 'status',
          description: 'Filter by comment status',
          type: 3,
          required: false,
          choices: [
            { name: 'Active Comments Only (default)', value: 'active' },
            { name: 'All Comments (including deleted)', value: 'all' },
            { name: 'Deleted Comments Only', value: 'deleted' },
            { name: 'Reported Comments Only', value: 'reported' },
            { name: 'Pinned Comments Only', value: 'pinned' },
            { name: 'Locked Comments Only', value: 'locked' }
          ]
        },
        {
          name: 'limit',
          description: 'Number of results per page (default: 5, max: 10)',
          type: 4,
          required: false,
          choices: [
            { name: '3 comments per page', value: 3 },
            { name: '5 comments per page', value: 5 },
            { name: '10 comments per page', value: 10 }
          ]
        },
        {
          name: 'page',
          description: 'Page number (default: 1)',
          type: 4,
          required: false
        }
      ]
    },
    {
      name: 'ban',
      description: 'Ban a user from the system',
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID to ban',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'reason',
          description: 'Reason for ban',
          type: 3,
          required: true
        },
        {
          name: 'shadow',
          description: 'Shadow ban (true/false)',
          type: 5,
          required: false
        }
      ]
    },
    {
      name: 'unban',
      description: 'Unban a user',
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID to unban',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'reason',
          description: 'Reason for unban',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'shadowban',
      description: 'Shadow ban a user',
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID to shadow ban',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'reason',
          description: 'Reason for shadow ban',
          type: 3,
          required: true
        }
      ]
    },
    {
      name: 'unshadowban',
      description: 'Remove shadow ban from a user',
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID to unshadow ban',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'reason',
          description: 'Reason for removing shadow ban',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'promote',
      description: 'Promote a user to higher role',
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID to promote',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'role',
          description: 'New role',
          type: 3,
          required: true,
          choices: [
            { name: 'Moderator', value: 'moderator' },
            { name: 'Admin', value: 'admin' },
            { name: 'Super Admin', value: 'super_admin' },
            { name: 'Owner', value: 'owner' }
          ]
        },
        {
          name: 'reason',
          description: 'Reason for promotion',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'demote',
      description: 'Demote a user to lower role',
      options: [
        {
          name: 'user_id',
          description: 'Platform user ID to demote',
          type: 3,
          required: true,
          autocomplete: true
        },
        {
          name: 'role',
          description: 'New role',
          type: 3,
          required: true,
          choices: [
            { name: 'User', value: 'user' },
            { name: 'Moderator', value: 'moderator' },
            { name: 'Admin', value: 'admin' },
            { name: 'Super Admin', value: 'super_admin' }
          ]
        },
        {
          name: 'reason',
          description: 'Reason for demotion',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'config',
      description: 'View or update system configuration',
      options: [
        {
          name: 'action',
          description: 'Action to perform',
          type: 3,
          required: true,
          choices: [
            { name: 'View Config', value: 'view' },
            { name: 'Update Config', value: 'update' }
          ]
        },
        {
          name: 'key',
          description: 'Configuration key',
          type: 3,
          required: false,
          choices: [
            { name: 'decorations_enabled (true/false)', value: 'decorations_enabled' },
            { name: 'points_enabled (true/false)', value: 'points_enabled' },
            { name: 'points_leaderboard_enabled (true/false)', value: 'points_leaderboard_enabled' },
            { name: 'announcements_enabled (true/false)', value: 'announcements_enabled' },
            { name: 'voting_enabled (true/false)', value: 'voting_enabled' },
            { name: 'reporting_enabled (true/false)', value: 'reporting_enabled' },
            { name: 'system_enabled (true/false)', value: 'system_enabled' },
            { name: 'fcm_notifications_enabled (true/false)', value: 'fcm_notifications_enabled' },
            { name: 'discord_notifications_enabled (true/false)', value: 'discord_notifications_enabled' },
            { name: 'points_per_comment (number)', value: 'points_per_comment' },
            { name: 'points_per_reply (number)', value: 'points_per_reply' },
            { name: 'points_per_upvote_received (number)', value: 'points_per_upvote_received' },
            { name: 'points_per_vote_cast (number)', value: 'points_per_vote_cast' },
            { name: 'points_per_pinned (number)', value: 'points_per_pinned' },
            { name: 'max_comment_length (number)', value: 'max_comment_length' },
            { name: 'rate_limit_comments_per_hour (number)', value: 'rate_limit_comments_per_hour' },
            { name: 'banned_keywords (JSON array)', value: 'banned_keywords' },
            { name: 'owner_users (JSON array)', value: 'owner_users' },
            { name: 'app_owner_users (JSON array)', value: 'app_owner_users' },
            { name: 'super_admin_users (JSON array)', value: 'super_admin_users' },
            { name: 'admin_users (JSON array)', value: 'admin_users' },
            { name: 'moderator_users (JSON array)', value: 'moderator_users' },
            { name: 'discord_notification_types (JSON array)', value: 'discord_notification_types' },
            { name: 'fcm_notification_types (JSON array)', value: 'fcm_notification_types' }
          ]
        },
        {
          name: 'value',
          description: 'New configuration value',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'notifications',
      description: 'Turn push notifications on or off for users (Super Admin only)',
      options: [
        {
          name: 'action',
          description: 'What to do',
          type: 3,
          required: true,
          choices: [
            { name: 'Status (show what is on/off)', value: 'status' },
            { name: 'Turn ON', value: 'on' },
            { name: 'Turn OFF', value: 'off' }
          ]
        },
        {
          name: 'type',
          description: 'Which notification (not needed for Status)',
          type: 3,
          required: false,
          choices: NOTIFICATION_TYPE_CHOICES
        }
      ]
    },
    {
      name: 'add',
      description: 'Configure a new server (Super Admin only)',
      options: [
        {
          name: 'server_name',
          description: 'Server name',
          type: 3,
          required: true
        },
        {
          name: 'guild_id',
          description: 'Discord guild ID',
          type: 3,
          required: true
        },
        {
          name: 'channel_id',
          description: 'Channel ID for comment notifications',
          type: 3,
          required: false
        },
        {
          name: 'moderation_channel_id',
          description: 'Channel ID for moderation notifications',
          type: 3,
          required: false
        },
        {
          name: 'role_id',
          description: 'Discord role ID for auto-assignment',
          type: 3,
          required: false
        }
      ]
    },
    {
      name: 'modlog',
      description: 'Full moderation history of a user (staff)',
      options: [
        { name: 'user_id', description: 'Platform user ID or username', type: 3, required: true, autocomplete: true },
        { name: 'platform', description: 'Only if the ID exists on several platforms', type: 3, required: false, choices: PLATFORM_CHOICES }
      ]
    },
    {
      name: 'note',
      description: 'View or add staff notes on a user',
      options: [
        { name: 'user_id', description: 'Platform user ID or username', type: 3, required: true, autocomplete: true },
        {
          name: 'action', description: 'What to do', type: 3, required: true,
          choices: [{ name: 'View', value: 'view' }, { name: 'Add', value: 'add' }, { name: 'Clear (admin)', value: 'clear' }]
        },
        { name: 'text', description: 'Note text (for add)', type: 3, required: false },
        { name: 'platform', description: 'Only if the ID exists on several platforms', type: 3, required: false, choices: PLATFORM_CHOICES }
      ]
    },
    {
      name: 'bans',
      description: 'List active bans, shadow bans and mutes (staff)',
      options: [
        {
          name: 'type', description: 'Filter', type: 3, required: false,
          choices: [{ name: 'All', value: 'all' }, { name: 'Bans', value: 'bans' }, { name: 'Shadow bans', value: 'shadowbans' }, { name: 'Mutes', value: 'mutes' }]
        },
        { name: 'page', description: 'Page number', type: 4, required: false, min_value: 1 }
      ]
    },
    {
      name: 'leaderboard',
      description: 'Points leaderboard',
      options: [
        { name: 'platform', description: 'Filter by platform', type: 3, required: false, choices: PLATFORM_CHOICES },
        { name: 'page', description: 'Page number', type: 4, required: false, min_value: 1 }
      ]
    },
    {
      name: 'mypoints',
      description: 'Show your own points (requires /register)'
    },
    {
      name: 'purge',
      description: 'Delete ALL live comments of a user (admin)',
      options: [
        { name: 'user_id', description: 'Platform user ID or username', type: 3, required: true, autocomplete: true },
        { name: 'reason', description: 'Reason', type: 3, required: true },
        { name: 'confirm', description: 'Set true to actually delete', type: 5, required: false },
        { name: 'platform', description: 'Only if the ID exists on several platforms', type: 3, required: false, choices: PLATFORM_CHOICES }
      ]
    },
    {
      name: 'audit',
      description: 'Recent moderation actions (staff)',
      options: [
        { name: 'limit', description: 'How many entries (5-25)', type: 4, required: false, min_value: 5, max_value: 25 },
        { name: 'moderator_id', description: 'Only actions by this moderator ID', type: 3, required: false }
      ]
    },
    {
      name: 'sync_status',
      description: 'Dantotsu sync health (staff)'
    },
    {
      name: 'announcements',
      description: 'Latest announcements'
    },
    {
      name: 'customizations',
      description: 'Customization catalog, or a user\'s equipped items',
      options: [
        { name: 'user_id', description: 'Platform user ID or username', type: 3, required: false, autocomplete: true },
        { name: 'platform', description: 'Only if the ID exists on several platforms', type: 3, required: false, choices: PLATFORM_CHOICES }
      ]
    }
  ]

  try {
    console.log(`🌍 Syncing ${globalCommands.length} global commands to Discord...`)

    const response = await fetch(
      `${DISCORD_API_BASE}/applications/${DISCORD_CLIENT_ID}/commands`,
      {
        method: 'PUT',
        headers: {
          'Authorization': `Bot ${DISCORD_BOT_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(globalCommands)
      }
    )

    if (!response.ok) {
      const errorData = await response.text()
      console.error('❌ Global command sync failed:', errorData)
      return new Response(
        JSON.stringify({ 
          error: 'Failed to sync global commands',
          status: response.status,
          details: errorData
        }),
        { status: response.status, headers: { 'Content-Type': 'application/json' } }
      )
    }

    const result = await response.json()
    console.log(`✅ Successfully synced ${result.length} global commands!`)

    return new Response(
      JSON.stringify({ 
        success: true,
        message: `Successfully synced ${result.length} global commands to Discord!`,
        commands: result.map((cmd: any) => ({
          name: cmd.name,
          description: cmd.description,
          id: cmd.id
        }))
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )

  } catch (error) {
    console.error('❌ Error syncing global commands:', error)
    return new Response(
      JSON.stringify({ 
        error: 'Internal server error during global command sync',
        details: 'Command sync request failed'
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    )
  }
}
