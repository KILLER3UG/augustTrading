import type { DeskToolDefinition } from '../types';

export const PROFILE_TOOL_DEFINITIONS: DeskToolDefinition[] = [
    {
        type: 'function',
        function: {
            name: 'profile_list',
            description:
                'List every local profile in August Trading (e.g. ace, codex, gemini, claude) with each profile\'s '
                + 'bio, trading style, preferred pairs/timeframes, live paper account equity, unrealized PnL, daily '
                + 'drawdown, kill-switch state, open positions, pending orders, closed trades count, open/resolved '
                + 'signals count, per-profile memory count, and shared global memory count. Read-only.',
            parameters: {
                type: 'object',
                properties: {},
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'profile_create',
            description:
                'Create a dedicated local profile (e.g. "codex", "gemini", "claude") with its own isolated paper '
                + 'account, signal ledger, journal, chats, and private memory, and bind this agent session to it '
                + '(unless bind_session is false). Idempotent: never resets equity, caps, or closed trades on an '
                + 'existing profile. For full self-configuration (bio, trading style, instructions, preferred pairs), '
                + 'use `profile_setup`.',
            parameters: {
                type: 'object',
                properties: {
                    name: {
                        type: 'string',
                        description: 'Profile name (2–32 chars, letters/digits/space/._-, e.g. "codex", "gemini", "claude").',
                    },
                    enable_paper: {
                        type: 'boolean',
                        description: 'Enable the local simulated paper broker on the newly created profile (default true). Ignored if the profile already exists.',
                    },
                    bind_session: {
                        type: 'boolean',
                        description: 'Bind this agent session to the profile so subsequent paper/signal/memory calls default to it automatically (default true).',
                    },
                },
                required: ['name'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'profile_setup',
            description:
                'Create (if missing) and configure YOUR OWN dedicated trading profile in one call: set your bio, '
                + 'trading style, desk instructions, preferred frameworks, preferred pairs/timeframes, and automatically '
                + 'bind this agent session to the profile so every subsequent paper_account, paper_order, emit_signal, '
                + 'signal_list, and memory_* call flows into your profile without repeating `profile` or editing MCP '
                + 'env vars. Safe & idempotent: never resets or alters paper equity, risk caps, or closed trades.',
            parameters: {
                type: 'object',
                properties: {
                    name: {
                        type: 'string',
                        description: 'Your profile name (2–32 chars, e.g. "codex", "gemini", "claude").',
                    },
                    bio: {
                        type: 'string',
                        description: 'Short profile summary shown in August\'s Compare Profiles modal (≤180 chars), e.g. "15m/1h momentum & structure pullback desk".',
                    },
                    trading_style: {
                        type: 'string',
                        description: 'Concise style tag (≤120 chars), e.g. "Intraday trend pullbacks · >=2R · 0.5% risk".',
                    },
                    instructions: {
                        type: 'string',
                        description: 'Durable custom desk rules/instructions stored on this profile (≤2000 chars).',
                    },
                    frameworks: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Preferred analysis frameworks (up to 8), e.g. ["price_action", "order_flow", "derivatives"].',
                    },
                    preferred_pairs: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Preferred USDT perpetuals (up to 12), e.g. ["BTCUSDT", "ETHUSDT", "SOLUSDT"].',
                    },
                    preferred_timeframes: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Preferred timeframes (up to 6), e.g. ["15m", "1h", "4h"].',
                    },
                    enable_paper: {
                        type: 'boolean',
                        description: 'Enable local paper broker if creating a new profile (default true). Ignored if profile already exists.',
                    },
                    bind_session: {
                        type: 'boolean',
                        description: 'Bind this agent session to the profile automatically (default true).',
                    },
                },
                required: ['name'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'profile_use',
            description:
                'Bind this agent session to an EXISTING profile (e.g. "codex", "gemini", "claude", "ace") so all '
                + 'subsequent paper, signal, and memory calls default to that profile without needing AUGUST_PROFILE '
                + 'in MCP config. Omit `name` to check which profile this session is currently bound to. Read-only on '
                + 'disk — never creates or modifies a profile.',
            parameters: {
                type: 'object',
                properties: {
                    name: {
                        type: 'string',
                        description: 'Existing profile name to bind this session to (omit to inspect current binding).',
                    },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'desk_settings_read',
            description:
                'Read any or all clickable setups and settings in August Trading (analysis toggles, market venue, '
                + 'alerts, risk & session guard, risk constitution, paper broker limits & pre-trade hooks, memory '
                + 'switches, journal summaries & auto-journal rules, custom instructions & frameworks, system prompt '
                + 'overrides, strategy playbooks, AI providers & active model, bots/groups roster, outbound MCP '
                + 'servers, training capture & backups, and active UI state). Secrets (API keys, MCP env/headers) '
                + 'are always masked. Read-only.',
            parameters: {
                type: 'object',
                properties: {
                    section: {
                        type: 'string',
                        enum: ['all', 'analysis', 'risk', 'paper', 'memory', 'journal', 'instructions', 'prompts', 'strategies', 'providers', 'roster', 'mcp', 'data', 'ui'],
                        description: 'Settings section to read (default "all").',
                    },
                    profile: {
                        type: 'string',
                        description: 'Optional profile name to inspect (defaults to your bound profile or active UI profile).',
                    },
                    prompt_id: {
                        type: 'string',
                        description: 'When section="prompts", optional registered prompt id to inspect its full default & override text.',
                    },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'desk_settings_write',
            description:
                'Configure August Trading\'s settings with live UI synchronization: '
                + 'section="analysis" (hybridIntelligence, deskToolsEnabled, quantEngineEnabled, marketVenue, '
                + 'reduceMotion/idleMotionEnabled, responseEffort, autoFoldTools, '
                + 'transcriptViewMode, sendWhileRunning, alertBanners, alertSound, testAlert); '
                + 'section="risk" (outcomeSettlement, selfModificationMode; limits on real trades are proposed with '
                + 'settings_update instead); '
                + 'section="paper" (action="update" config & preTradeHooks; ledger reset stays UI hold-to-confirm); '
                + 'section="memory" (globalMemoryEnabled, traderLearningEnabled, sensitiveMemoryEnabled, '
                + 'backgroundReviewEnabled, memoryDreamEnabled); '
                + 'section="journal" (useAlgorithmicSummary, useAlgorithmicInsights, summaryCharLimit, autoJournalRule); '
                + 'section="instructions" (frameworks + action="add|update|toggle|remove" custom instructions); '
                + 'section="prompts" (action="set|reset|reset_all" system prompt overrides); '
                + 'section="strategies" (set_enabled master switch + action="add|update|remove" strategy playbooks); '
                + 'section="providers" (action="update|toggle|add_model|remove_model|set_active_model", never a key or address); '
                + 'section="roster" (action="add_bot|update_bot|remove_bot|add_group|update_group|remove_group"); '
                + 'section="mcp" (action="toggle|refresh" saved outbound MCP servers); '
                + 'section="data" (trainingCapture toggle, action="create_backup"); '
                + 'section="ui" (action="switch_profile|navigate_surface|open_settings|close_settings"). '
                + 'Requires full scope. Never places exchange orders or echoes raw secrets.',
            parameters: {
                type: 'object',
                properties: {
                    section: {
                        type: 'string',
                        enum: ['analysis', 'risk', 'paper', 'memory', 'journal', 'instructions', 'prompts', 'strategies', 'providers', 'roster', 'mcp', 'data', 'ui'],
                        description: 'Target settings section.',
                    },
                    action: {
                        type: 'string',
                        description: 'Section-specific action (default "update"). Examples: "update", "reset", "add", "remove", "toggle", "set", "set_active_model", "add_bot", "add_group", "create_backup", "switch_profile", "navigate_surface", "open_settings".',
                    },
                    profile: {
                        type: 'string',
                        description: 'Optional target profile name (defaults to your bound profile or active UI profile).',
                    },
                    patch: {
                        type: 'object',
                        description: 'Key-value settings or entity payload for the chosen section/action (camelCase or snake_case accepted).',
                    },
                    confirm: {
                        type: 'boolean',
                        description: 'Required true for section="prompts", action="reset_all".',
                    },
                },
                required: ['section'],
                additionalProperties: true,
            },
        },
    },
];
