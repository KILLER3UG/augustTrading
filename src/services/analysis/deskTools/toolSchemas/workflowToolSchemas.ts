import { DeskToolDefinition } from '../types';
import { READ_PAGE_CHARS } from '../toolCache';
import { SKILL_BODY_SECTIONS } from '../../../../utils/skillFrontmatter';
import { clipReceipt } from '../../../../utils/harnessMarks';

export const WORKFLOW_TOOL_DEFINITIONS: DeskToolDefinition[] = [

    {
        type: 'function',
        function: {
            name: 'suggest_next',
            description:
                'End a turn that leaves the trader a DECISION with one short question and 1-3 buttons under your reply, so they tap instead of typing. kind "reply" sends the button text as their next message; kind "watch" arms a price alert at a level when tapped. First option = your recommendation. Call it once, last, only when a real choice is pending — not after a plain answer. Never list the options again in prose.',
            parameters: {
                type: 'object',
                properties: {
                    question: { type: 'string', description: 'The one decision, ≤120 chars, no recommendation in it.' },
                    options: {
                        type: 'array',
                        description: '1-3 buttons, recommendation first.',
                        items: {
                            type: 'object',
                            properties: {
                                label: { type: 'string', description: '1-4 words, ≤28 chars.' },
                                kind: { type: 'string', enum: ['reply', 'watch'] },
                                text: { type: 'string', description: 'reply: the message sent when tapped (default: the label).' },
                                symbol: { type: 'string', description: 'watch: instrument (default: the chart symbol).' },
                                price: { type: 'number', description: 'watch: the level to alert at.' },
                            },
                            required: ['label', 'kind'],
                            additionalProperties: false,
                        },
                    },
                },
                required: ['question', 'options'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'standing_trigger',
            description:
                'The trader\'s standing "whenever X, do Y" rules, run by the harness so they never depend on you remembering. Use when the trader says whenever / every time / each time / before every. action "create" arms one: kind price_cross (symbol, level, side above|below; fires when TWO 5m bars in a row close beyond the level — confirm "close" for one bar, "touch" for the first print, only when the trader asks for faster; "retest" wakes only after the break comes back to the level and closes away again, when the trader wants break-and-retest), funding (symbol, threshold_pct in percent, e.g. 0.05), session_open (session Asia|London|NewYork), session_sweep (symbol, session, side high|low — fires when price trades through that session\'s completed range), signal_resolved (symbol optional), market_scan (EVERY USDT perp, on each closed candle; use it when the trader says watch the market / all coins / tell me if anything is tradable; interval 15m|1h|4h default 1h, side long|short optional, min_score default 9, min_volume_musd default 10; a fire shows the trader a banner with a sound), before_commit (require_tool — the harness holds every emit_signal/present_trade until that tool ran this turn). instruction = what you must do when it fires, in the trader\'s words. Fires on the transition, never on a state that already held (market_scan also reports what is live at the first scan); 30-min cooldown (market_scan still alerts the trader inside it, but does not wake you); expires after days (default 14, market_scan 60, max 60). "list" shows them; "remove" deletes one by id.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['create', 'list', 'remove'] },
                    kind: { type: 'string', enum: ['price_cross', 'funding', 'session_open', 'session_sweep', 'signal_resolved', 'market_scan', 'before_commit'] },
                    symbol: { type: 'string' },
                    level: { type: 'number' },
                    side: { type: 'string', enum: ['above', 'below', 'high', 'low', 'long', 'short'] },
                    interval: { type: 'string', enum: ['15m', '1h', '4h'], description: 'market_scan: the candle each scan waits for.' },
                    min_score: { type: 'number', description: 'market_scan: screener score a coin must reach.' },
                    min_volume_musd: { type: 'number', description: 'market_scan: 24h volume a coin must trade, in millions of USD.' },
                    threshold_pct: { type: 'number' },
                    session: { type: 'string', enum: ['Asia', 'London', 'NewYork'] },
                    require_tool: { type: 'string' },
                    confirm: { type: 'string', enum: ['close2', 'close', 'touch', 'retest'], description: 'price_cross: close2 (default) = two 5m closes in a row beyond the level; close = one 5m close; touch = the first mark through it; retest = wake only after the break comes back to the level and closes away again (fewer, cleaner wakes; misses breaks that never retest).' },
                    instruction: { type: 'string', description: 'What to do when it fires.' },
                    days: { type: 'number' },
                    id: { type: 'string', description: 'remove: the trigger id.' },
                },
                required: ['action'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'background_task',
            description:
                'Hand off a job that runs while the trader does something else: "watch SOL into the NY open and tell me if it reclaims 180". The background model checks a fresh snapshot of the symbol every every_min minutes until the job is done or hours pass, then the result is posted back into this chat. action "start" (title, instruction = what to watch for and what counts as done, symbol, every_min 5-60 default 15, hours ≤24 default 4), "list", "cancel" (id). At most 4 running. Use a watch_price instead when the job is just one price level.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['start', 'list', 'cancel'] },
                    title: { type: 'string' },
                    instruction: { type: 'string' },
                    symbol: { type: 'string' },
                    every_min: { type: 'number' },
                    hours: { type: 'number' },
                    id: { type: 'string' },
                },
                required: ['action'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'desk_rules',
            description:
                'The rules YOU wrote in your daily/weekly reviews of your graded record, and what you learned. action "list" shows every rule (shadow = being tested on the tape, adopted = passed its test, retired = unlearned, with the reason) plus your lessons and latest review note. action "retire" removes a shadow or adopted rule — use it when the TRADER says a rule is wrong; give their reason. Rules are adopted and retired by the evidence in code; you cannot adopt one by hand.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['list', 'retire'], description: 'list (default) or retire.' },
                    id: { type: 'string', description: 'The rule id to retire (from list).' },
                    reason: { type: 'string', description: 'Why it is retired — the trader\'s words.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'skill_manage',
            description:
                'Create, patch, archive or unarchive a playbook SKILL. Call skill_index and review the library in an EARLIER round, and skill_view the target before patching; a patch MUST carry the if_version that view showed. Create needs ## sections When to Use / Procedure (Steps accepted) / Pitfalls / Verification, and the body may only name desk tools that exist in the catalogue. An agent-created or agent-patched skill starts at status "probation" and is NEVER self-promoted to verified — promotion is decided by the signal ledger (nEffective >= 6). Prefer a targeted patch (old_text → new_text) over a rewrite. Every mutation returns a receipt with an undo snapshot.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['create', 'patch', 'archive', 'unarchive'] },
                    slug: { type: 'string', description: 'The skill slug (lowercase letters, digits, hyphens).' },
                    name: { type: 'string', description: 'create: display title.' },
                    description: { type: 'string', description: 'create/patch: one line saying WHEN the skill applies.' },
                    body: { type: 'string', description: 'create: the full markdown body with the four ## sections.' },
                    old_text: { type: 'string', description: 'patch: the exact body text to replace (must occur exactly once).' },
                    new_text: { type: 'string', description: 'patch: the replacement text.' },
                    if_version: { type: 'string', description: 'patch: the version skill_view showed — a mismatch refuses the write.' },
                    reason: { type: 'string', description: 'Concise rationale for creating, patching, archiving, or unarchiving this skill.' },
                },
                required: ['action', 'slug'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'update_plan',
            description:
                'OPTIONAL checklist for a genuinely MULTI-STEP task (>= 3 phases: a playbook audit, a multi-symbol scan, a post-mortem). Call it IN PARALLEL with your Round 1 tools — it must not cost an extra round. It shows the trader a collapsed "In progress X/Y" pill they can open; it does NOT persist and is not a signal or a memory. NEVER call it on a simple question or a 1–2 step task, and never as a substitute for doing the work. One call with all steps; update statuses only when they genuinely change.',
            parameters: {
                type: 'object',
                properties: {
                    steps: {
                        type: 'array',
                        description: '1–12 concise steps, oldest first. Default status is pending.',
                        items: {
                            type: 'object',
                            properties: {
                                id: { type: 'string', description: 'Stable short id, unique within this plan.' },
                                label: { type: 'string', description: 'One line, at most 80 chars.' },
                                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
                            },
                            required: ['id', 'label'],
                            additionalProperties: false,
                        },
                    },
                },
                required: ['steps'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_goals',
            description:
                'List the trader\'s goal environments. A goal is durable work state — objective, next step, inputs, outputs, triggers and a tool policy — stored as JSON in the notebook goals folder. Call this when the trader asks what you are working on, before creating a new goal, or when a message may belong to one.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'open_goal',
            description:
                'Read ONE goal environment in full: objective, next step, inputs, outputs, triggers, tool policy and the recent revision history. Use it before acting inside a goal or before editing it.',
            parameters: {
                type: 'object',
                properties: { slug: { type: 'string', description: 'The goal slug exactly as list_goals prints it.' } },
                required: ['slug'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'create_goal',
            description:
                'Create a new goal environment. It is written immediately as a JSON file in the notebook goals folder and is versioned; the trader can see and restore it. A goal\'s allowed_tools may only narrow the tools this seat already has. Pass focused:true only when this goal should become the active work environment now (it applies from the NEXT turn).',
            parameters: {
                type: 'object',
                properties: {
                    title: { type: 'string', description: 'Short goal name, e.g. "Q4 journal review"' },
                    objective: { type: 'string', description: 'What done looks like; the durable aim, not the next step' },
                    status: { type: 'string', enum: ['active', 'paused', 'done'], description: 'Default active' },
                    next: { type: 'string', description: 'The next concrete step' },
                    inputs: { type: 'string', description: 'JSON array of {kind, ref, note?}; kind is notebook|skill|strategy|memory|watch|symbol|bot|url' },
                    outputs: { type: 'string', description: 'JSON array of {kind, ref, note?} — what this goal produces' },
                    triggers: { type: 'string', description: 'JSON array of {kind:"message",match:[phrases]} | {kind:"price",watchId} | {kind:"session",when:"start"}' },
                    allowed_tools: { type: 'array', items: { type: 'string' }, description: 'Tool names this goal may use; omit for the seat\'s normal list. Can only narrow.' },
                    focused: { type: 'boolean', description: 'Make this the active goal environment now' },
                    bot_id: { type: 'string', description: 'Optional agent/bot that owns this goal' },
                    strategy: { type: 'string', description: 'Optional strategy slug this goal follows' },
                },
                required: ['title', 'objective'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'update_goal',
            description:
                'Change the goal you are working inside — objective, next step, status, inputs, outputs, triggers, tool policy or focus. The edit is DIRECT and versioned; the previous snapshot is kept in history and can be restored. The goal can only narrow this seat\'s tools, never add one. Pass if_version to avoid overwriting a concurrent edit; a mismatch returns the current goal so you merge and retry in the same turn.',
            parameters: {
                type: 'object',
                properties: {
                    slug: { type: 'string', description: 'The goal to edit' },
                    if_version: { type: 'number', description: 'The version open_goal/list_goals last showed you' },
                    title: { type: 'string' },
                    objective: { type: 'string' },
                    status: { type: 'string', enum: ['active', 'paused', 'done'] },
                    next: { type: 'string' },
                    inputs: { type: 'string', description: 'JSON array of {kind, ref, note?}' },
                    outputs: { type: 'string', description: 'JSON array of {kind, ref, note?}' },
                    triggers: { type: 'string', description: 'JSON array of message/price/session triggers' },
                    allowed_tools: { type: 'array', items: { type: 'string' }, description: 'Replace the goal tool policy; may only narrow this seat\'s list' },
                    focused: { type: 'boolean', description: 'Make this the active goal environment (or release focus)' },
                },
                required: ['slug'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'restore_goal',
            description:
                'Restore a previous goal version as a NEW revision. Use it when a goal edit went wrong; the restore itself is recorded in history and the current state is kept as its previous snapshot.',
            parameters: {
                type: 'object',
                properties: {
                    slug: { type: 'string' },
                    version: { type: 'number', description: 'The `version` shown in the history entry you want' },
                },
                required: ['slug', 'version'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_self_changes',
            description:
                'Read the harness change ledger: every change to the agent\'s own behavior knobs and prompt text, with its previous value, status and evidence. Call it before proposing a change (a target already in force must be reverted first) and whenever the trader asks what you have changed about yourself.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'propose_self_change',
            description:
                'Change the harness you are running in, now. Only works when the trader enabled self-modification. kind:"knob" moves an open behavior knob (thinking effort, confirmed-skill library cap); it applies immediately and AUTO-REVERTS after 24h. kind:"prompt" writes a prompt OVERRIDE for one registered prompt id (target = the id, e.g. "analysis.risk_rules"); it applies now, does NOT auto-revert, and the ledger keeps the previous text for revert_self_change. kind:"setting" toggles Hybrid Intelligence or Desk Tools (target = "hybridIntelligence" or "deskToolsEnabled", value = a boolean); it RECORDS a proposal for the trader\'s confirmation card and NEVER toggles the setting itself. Risk settings, privacy switches, the memory off-switch and self-modification itself are blocked. Say why in one sentence.',
            parameters: {
                type: 'object',
                properties: {
                    kind: { type: 'string', enum: ['knob', 'prompt', 'setting'], description: 'Which surface you are changing' },
                    target: { type: 'string', description: 'kind "knob": knob name (e.g. "responseEffort"). kind "prompt": the registered prompt id (e.g. "analysis.risk_rules"). kind "setting": "hybridIntelligence" or "deskToolsEnabled".' },
                    value: { type: 'string', description: 'The value in JSON form: "fast" for an effort tier, 60 for a number, the FULL prompt text for a prompt override.' },
                    reason: { type: 'string', description: 'Why this change makes the work better — verbatim in the audit ledger' },
                },
                required: ['kind', 'target', 'value', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'revert_self_change',
            description:
                'Undo one change from the ledger, restoring the exact previous value it recorded. You may revert a change you made; a change the trader made is theirs to revert.',
            parameters: {
                type: 'object',
                properties: {
                    id: { type: 'string', description: 'The ledger id exactly as list_self_changes prints it' },
                },
                required: ['id'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'skill_index',
            description:
                'List EVERY skill in the library: slug, title and the description that says when it applies. '
                + 'Call this BEFORE writing a skill. If an existing skill already covers the procedure, update it '
                + 'or merge into it instead of creating a second one.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'skill_write',
            description:
                'Create, update or merge ONE skill. This is the only skill write. '
                + 'First call skill_index in an earlier round and review every description; open related skills with skill_view. '
                + 'CREATE (new slug or name) and UPDATE both scan the library for a near-duplicate: a match is REFUSED and the '
                + 'closest skills are returned — update one, or pass supersedes to merge. '
                + 'UPDATE (slug + if_version): rewrites the SKILL.md with the body you give. A stale if_version writes '
                + 'nothing and returns the current bytes. '
                + 'MERGE (supersedes): after the survivor lands, the named skills are DELETED, so read them first — their '
                + 'bundled files move under the survivor rather than being lost. '
                + 'The head is exactly what you write: name + description frontmatter, then your markdown body. '
                + 'Long material goes in the skill folder: pass files with paths under references/, templates/, scripts/ or '
                + 'assets/ and address them from the body. Scripts are stored, never executed. '
                + 'Do not narrate this write in your reply.',
            parameters: {
                type: 'object',
                properties: {
                    slug: { type: 'string', description: 'The skill slug. An existing slug updates that skill in place; a new one creates it. Omit to derive it from the name.' },
                    name: { type: 'string', description: 'Short display title, e.g. "Breakout retest". Required on create.' },
                    description: { type: 'string', description: 'What it does, then "Use this skill whenever <trigger phrases>. Do NOT use for <one exclusion>." This is the activation key and the duplicate scan reads it. Required.' },
                    body: { type: 'string', description: `The full SKILL.md body in markdown — the procedure a reader follows. Use these headings: ${SKILL_BODY_SECTIONS.map(s => `## ${s}`).join(', ')}. Required.` },
                    files: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                path: { type: 'string', description: 'Relative to the skill folder and under one of references/, templates/, scripts/, assets/ — e.g. "references/pullback-table.md".' },
                                content: { type: 'string', description: 'The file text. Text only: the notebook stores characters, not binary assets.' },
                            },
                            required: ['path', 'content'],
                            additionalProperties: false,
                        },
                        description: 'Optional support files to write with this skill. SKILL.md itself is not a support file — that is `body`.',
                    },
                    if_version: { type: 'string', description: 'UPDATE only: the version skill_view/skill_index showed you. A mismatch returns the current content and writes nothing.' },
                    supersedes: { type: 'array', items: { type: 'string' }, description: 'Slugs this skill absorbs. They are DELETED after the survivor lands. Use after reading them and folding what matters into the body.' },
                },
                required: ['description', 'body'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'propose_strategy',
            description:
                'Propose a named TRADE PLAN (a strategy): how to get in, what makes it wrong, and the levels and size. '
                + 'A skill says WHEN to act; a strategy says HOW. Use this when the same setup keeps coming up and its '
                + 'entry/stop/target should be ONE shared plan rather than restated in every skill. Lands as a draft the '
                + 'human activates; a plan with no invalidation is refused, because a plan that cannot be proven wrong '
                + 'can never be retired by evidence.',
            parameters: {
                type: 'object',
                properties: {
                    name: { type: 'string', description: 'Short strategy name, e.g. "Liquidity-sweep reclaim"' },
                    description: { type: 'string', description: 'One sentence: what this plan is for' },
                    entry: { type: 'string', description: 'How to enter — a price, a zone, or a condition (not a number you cannot see)' },
                    invalidation: { type: 'string', description: 'What would prove the setup wrong — required' },
                    stop: { type: 'string', description: 'The protective level' },
                    target: { type: 'string', description: 'The first objective' },
                    sizing: { type: 'string', description: 'Risk budget or size rule, e.g. "0.5% of equity"' },
                    conditions: { type: 'string', description: 'JSON array of what must be true for this to be tradable now' },
                    coin: { type: 'string', description: 'Coin scope (e.g. BTC) or empty for any market' },
                    direction: { type: 'string', enum: ['Long', 'Short', 'Neutral'], description: 'Plan direction' },
                    family: { type: 'string', description: 'Pattern family this plan is for' },
                    timeframe: { type: 'string', description: 'Timeframe the plan was reasoned on, e.g. "15m"' },
                },
                required: ['name', 'entry', 'invalidation'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'read_tool_output',
            description:
                `Page through a desk result that was clipped this turn. Any tool output ending in a ${clipReceipt('ta-…')} line keeps its UNSHOWN bytes under that id — call this with the id (and the \`next offset\` the reply names) instead of reasoning around the gap or re-running the original tool. An id from an earlier run is gone; do not retry it.`,
            parameters: {
                type: 'object',
                properties: {
                    id: { type: 'string', description: 'The ta-… id from the clipped result.' },
                    offset: { type: 'number', description: 'Character offset to start at (default 0).' },
                    limit: { type: 'number', description: `Characters to return (default and maximum ${READ_PAGE_CHARS}; ask again with the offset the last page names for more).` },
                },
                required: ['id'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'web_search',
            description:
                'Search the public web for crypto news, macro events (FOMC, CPI, NFP), exchange incidents, or coin-specific catalysts that could affect the trade. ' +
                'A result starting with DATA_UNAVAILABLE means the search itself failed — it is NOT evidence that no news exists.',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'Focused search query, e.g. "BTC ETF flows today" or "FOMC calendar this week".',
                    },
                },
                required: ['query'],
                additionalProperties: false,
            },
        },
    },
];
