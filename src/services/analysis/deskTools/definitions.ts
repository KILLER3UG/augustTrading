import { DeskToolDefinition } from './types';
import { READ_PAGE_CHARS } from './toolCache';
import { seatAllows, seatAllowsMcp } from './guards';
/**
 * Desk tools — live lookups analysts can call before writing the trade brief.
 * Uses existing market services + a keyless web search (DuckDuckGo).
 * Confirmed ToolForge tools (model-authored HTTP recipes, services/tools/
 * toolForge) merge into the same loop via their own hardened executor.
 */

import type { ProviderConfig } from '../../../types/provider';
import type { SkillWriteReview } from '../../learning/SkillFileService';
import type { Kline } from '../../../types/message';
import { getHarnessSettings } from '../../../utils/harnessSettings';
import {
    DUCKDUCKGO_API_BASE,
    DUCKDUCKGO_HTML_BASE,
    DEFAULT_SYMBOL,
} from '../../../config/exchangeEndpoints';
import {
    KLINE_INTERVALS_5M_TO_1H,
    KLINE_INTERVALS_15M_TO_4H,
    KLINE_INTERVALS_15M_TO_1D,
    KLINE_INTERVALS_5M_TO_4H,
    KLINE_INTERVALS_5M_TO_1D,
    KLINE_INTERVALS_ALL_INTRADAY_1D,
} from '../../../utils/chartIntervals';
import {
    ACTIONABLE_TOOL_META,
    ACTIONABLE_TOOLS,
    CACHEABLE_TOOLS,
    isBlockedInPlanMode,
    MEMORY_OFF_TOOLS,
    STAMPED_TOOLS,
    STATEFUL_DESK_TOOLS,
    TOOL_LABELS,
    toolLabel,
    UNTRUSTED_RESULT_TOOLS,
} from '../../../utils/toolKinds';
import { skillFormatIssues, SKILL_BODY_SECTIONS } from '../../../utils/skillFrontmatter';
import { baseOf } from '../../../utils/symbol';
import { phtStamp } from '../../../utils/timezone';
import { compactKlineRow, fullKlineRow } from '../../../utils/klineRows';
import {
    RECENT_TRADES_WINDOW,
    buildRecentTradesBrief,
    selectRecentTrades,
    tallyLine,
} from '../../../utils/recentTradesBrief';
import type { FinishReason } from '../../../utils/finishReason';
import { truncatesOutput } from '../../../utils/finishReason';
import { fenceUntrusted } from '../../../utils/untrusted';
import {
    clipNote, clipReceipt, dataUnavailable, findArtifactIdIn, findClipIn, harnessNoteLegend, harnessTurn,
    isDataUnavailable, MINIMAL_CLIP_NOTE, neutralizeHarnessNotes,
} from '../../../utils/harnessMarks';
import { buildMemoryHints } from '../../../utils/memoryHints';
import { extractTraderQuestion, TRADER_QUESTION_MARKER } from '../../trade/tradeChatContext';
import { HARNESS_CONTRACT_PROMPT } from '../../../constants/prompts';
import type { GoalPatch, GoalRef, GoalTrigger } from '../../../schemas/goal';
import { executeForgedTool, confirmedForgedToolDefinitions } from '../../tools/toolForge';
import type { ChatMessage, ChatRequestOptions } from '../../providers/GenericProviderService';
import { sendChatTurn, streamChatRequest } from '../../providers/GenericProviderService';
import { carryOverSkillBodies, compactForWire } from '../../providers/contextCompact';
import { DEFAULT_OUTPUT_RESERVE_TOKENS, measuredContextWindow, outputTokenBudget } from '../../../utils/contextWindow';
import { stepEffortDown, type ReasoningEffort } from '../../providers/reasoningControls';
import { calculateCorrelationRisk } from '.././CorrelationRiskService';
import { filterTradesBySimulationMode, countSimulatedTrades, isSimulatedTrade, type SimulationStatsMode } from '../../tracking/paperExecution';
import { paperAccountSnapshot, submitPaperOrder } from '../../paper/PaperBrokerService';
import type { PaperOrderAction, PaperSide } from '../../paper/paperCore';
import { MARKET_TOOLS, CHART_ACTION_TOOL_DEFS, deskToolsMandateFor, TEXT_TOOL_FALLBACK_PROMPT, shouldOfferChartImageTool } from '.././deskToolShared';
import {
    canonicalizeArgsForHash,
    coerceToolArguments,
    formatTypedRepairRejection,
    recordCoercionAudit,
    stampAutoRepairBudgetOnRejection,
} from '.././toolArgCoercionCore';
import { checkTurnIdempotency, recordTurnIdempotency } from '.././turnIdempotencyCore';
import { PLAYBOOK_IDS, REPLAY_SUPPORTED_SETUPS } from '../../../types/playbook';
// The moved vocabulary is re-exported for the lazy consumers and the
// contract suite: one definition, two addresses.
import {
    fetchDerivativesData,
    fetchFundingRate,
    fetchFuturesOHLCV,
    fetchFuturesTicker24h,
    fetchMarkIndex,
    fetchOrderBookDepth,
    fetchRecentLiquidations,
    normalizeSymbol,
    verifySymbolAgainstUniverse,
    estimateBookSlippage,
    fetchDeribitOptionsContext,
} from '.././MarketDataService';
// The market-structure tools ride in LAZY, like the hybrid packet: the cores
// and their adapter stay out of the entry graph until a seat actually calls
// one (O-146 — the entry chunk is over its ratchet; a static import here
// grows it for every boot). Types are erased, so they may import statically.
import type { ProfileAnchor } from '.././marketTools';
import { candleAlignedTtlMs } from '../../../utils/candleTtl';
import { CHART_INTERVALS, intervalSeconds, type ChartInterval } from '../../../utils/chartIntervals';

/** The one lazy door to the market-structure tool adapters. */
const importMarketTools = (): Promise<typeof import('.././marketTools')> => import('.././marketTools');
import { SCORE_FORMULA } from '../../trade/bestSetups';
import { getSessionContext } from '../../infrastructure/SessionService';
import { handleRecallTool } from '../../learning/MemoryRetrievalService';
import { formatFormingCandleLine, formatLiveMarkStamp, type FormingCandle } from '../../trade/tradeChatContext';
import type { SignalMemoryRecipe } from '../../../types/signal';
import { computeSetupClusterStats } from '../../learning/setupClusterStats';
import { wilsonInterval95 } from '../../signals/signalAccuracy';
import { MIN_RATE_SAMPLE } from '.././journalTools';
import {
    RECEIPT_CHARS,
    clearToolArtifacts,
    isReadBackTool,
    readToolArtifact,
    storeToolArtifact,
} from '.././toolArtifactStore';
import type { LoggedTrade } from '../../../types';
import type { ToolAction } from '../../../types/message';
import type { ChartDrawing } from '../../trade/chartDrawings';
import { computeAtr14, evaluateChartDrawings } from '../../trade/chartGeometry';
import { clearTurnPlan } from '../../trade/turnPlan';
import type { RuinRiskResult } from '.././MonteCarloService';
import type { ChartSnapshot } from '../../../components/trade/TradingChart';
import type { DiagnosisBrief } from '../../tracking/diagnosisBrief';
import { PANEL_MAIL_TOOLS, type PanelMailbox } from '.././PanelMailbox';
import { intersectGoalPolicy, type SeatToolGrant } from '../../../utils/toolKinds';
import { recordUsage, sameCommitArgs } from '../../learning/featureUsage';

export const DESK_TOOL_DEFINITIONS: DeskToolDefinition[] = [
    {
        type: 'function',
        function: {
            name: 'amend_memory',
            description:
                'Apply a CORRECTION to an existing Trader Notebook file (not skills, not diary) DIRECTLY — no approval queue. ' +
                'The log keeps the before/after and Undo. A correction to rules/ or profile/ needs `quote` — a verbatim ' +
                'snippet of the trader’s own message — and is refused without one. Use sparingly; prefer this over a ' +
                'duplicate contradicting note. Do not narrate this write in your reply.',
            parameters: {
                type: 'object',
                properties: {
                    file_name: { type: 'string', description: 'Exact notebook file name, e.g. "my-edge.md"' },
                    kind: { type: 'string', enum: ['edit', 'supersede'], description: 'edit = replace the whole file content; supersede = append a correcting section' },
                    proposed_content: { type: 'string', description: 'The corrected markdown content (edit) or the correcting section (supersede)' },
                    reason: { type: 'string', description: 'Why the current content is wrong — cite the evidence' },
                    quote: { type: 'string', description: 'A verbatim snippet (8–400 chars) of the trader’s message stating the correction. Required for rules/ and profile/.' },
                    if_version: { type: 'number', description: 'The target file’s version (updatedAt) the correction was based on. A mismatch returns the current content and writes nothing.' },
                },
                required: ['file_name', 'kind', 'proposed_content', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'forge_tool',
            description:
                'Propose a NEW desk tool for later turns when the tools you need do not exist. ' +
                'Declarative HTTPS GET recipe only — never code. The OFFERED schema is the whole contract: ' +
                'name (snake_case), description, parameters_json (a JSON object of name -> string|number|boolean), ' +
                'urlTemplate (https://, {param} slots) and extractPath (dot path into the JSON response). ' +
                'Anything else you add is ignored, so do not promise the trader a method, cache TTL or ' +
                'request mapping this tool cannot set. The proposal lands as a CANDIDATE — a human must ' +
                'approve it in Settings before it can ever run.',
            parameters: {
                type: 'object',
                properties: {
                    name: { type: 'string', description: 'snake_case tool name, e.g. funding_history' },
                    description: { type: 'string', description: 'What it returns and when to use it' },
                    urlTemplate: { type: 'string', description: 'https:// URL template with {param} slots' },
                    parameters_json: { type: 'string', description: 'JSON object mapping param name -> "string"|"number"|"boolean"' },
                    extractPath: { type: 'string', description: 'Dot path to extract from the JSON response, e.g. data.result' },
                },
                required: ['name', 'description', 'urlTemplate', 'parameters_json'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'write_memory_note',
            description:
                'Write or APPEND a durable lesson/knowledge note into your own Trader Notebook '
                + '(folder + file name you choose, markdown content). Use when the market just taught '
                + 'you something worth remembering across sessions — a repeatable pattern, a mistake to '
                + 'avoid, an invalidation rule. DIRECT write: it lands immediately; the chat shows a chip. '
                + 'STATEMENT RULE: anything saved into rules/ or profile/, or any note the trader stated, '
                + 'needs `quote` — a verbatim snippet of the trader’s own message. Without a valid quote the '
                + 'write is routed to reflections/ as [observed n=N] context, never a rule; `n` is required '
                + 'for that route. Never narrate this write in your reply.',
            parameters: {
                type: 'object',
                properties: {
                    folder: { type: 'string', description: 'Notebook folder, e.g. "lessons", "rules", "market-conditions" or "profile"' },
                    file_name: { type: 'string', description: 'File stem, e.g. "btc-funding-exhaustion" (no .md needed)' },
                    content: { type: 'string', description: 'Markdown content — a timeless statement, not a session log' },
                    quote: { type: 'string', description: 'A verbatim snippet (8–400 chars) of the TRADER’s own message that states this. Required for rules/ and profile/; without it the note is observed context.' },
                    n: { type: 'number', description: 'Observed route only: the sample size the pattern was inferred over. Shown as [observed n=N].' },
                    if_version: { type: 'number', description: 'On append to an existing note: the `version` the last write returned. A mismatch returns the current content (saved:false, conflict:true) — merge and retry.' },
                },
                required: ['folder', 'file_name', 'content'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'skill_view',
            description:
                'Read ONE skill before acting on a task its description matches: call with {"skill":"<slug>"}. '
                + 'Without file_path: the skill\'s full body plus its bundled files (references/templates), ready to follow. '
                + 'With file_path: ONE bundled file from the listed names. Skills carry instructions that are not in '
                + 'your training data; reading one costs far less than redoing its work wrong.',
            parameters: {
                type: 'object',
                properties: {
                    skill: { type: 'string', description: 'The skill\'s name/slug exactly as the skills index lists it.' },
                    file_path: { type: 'string', description: 'Optional: one bundled file path from the L1 listing, e.g. "references/entry-checklist.md".' },
                },
                required: ['skill'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_notebook_map',
            description:
                'Read the Trader Notebook map: every folder, every file with a short excerpt. Call this '
                + 'BEFORE writing or amending memory so you extend the right file instead of duplicating '
                + 'knowledge. Also lists existing skills with their descriptions.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'remember',
            description:
                'Save a durable memory about THIS USER / the collaboration — the four kinds: "user" = who they are '
                + '(experience, risk appetite, instruments, routine); "feedback" = how they want you to work '
                + '(a correction or a confirmed approach — the body MUST end with **Why:** and **How to apply:**); '
                + '"project" = ongoing work/goals/constraints not derivable from the journal (use absolute dates); '
                + '"reference" = pointers (what "the vault" means, an external dashboard URL). One fact per entry. '
                + 'Check the memory index in your instructions FIRST: if a similar entry exists, pass its slug to '
                + 'UPDATE it rather than duplicating; do NOT store what the notebook/journal already records, and '
                + 'never store what only matters to this one conversation.',
            parameters: {
                type: 'object',
                properties: {
                    slug: { type: 'string', description: 'Existing entry slug to UPDATE, or omit to create (a kebab-case slug is derived from name).' },
                    if_version: { type: 'number', description: 'On UPDATE only: the version the index/read last showed you. A mismatch returns the current content (saved:false, conflict:true) — merge and retry in the same turn.' },
                    aliases: { type: 'array', items: { type: 'string' }, description: 'Optional extra match words for recall (e.g. ["bun"]). Max 8.' },
                    name: { type: 'string', description: 'Short display title for the entry, 2–5 words, e.g. "User runs 15m scalps" — shown as the row label. On create it also derives the slug.' },
                    kind: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'], description: 'Memory kind.' },
                    subject: { type: 'string', enum: ['profile', 'preference', 'topic', 'area', 'person'], description: 'What the fact is ABOUT — the person or thing the claim concerns (optional; derived from kind when omitted). "person" for a fact about someone other than the trader.' },
                    section: { type: 'string', description: 'The display section on Settings → Memory, e.g. "Trading", "Risk", "Instruments", "Psychology", "Process". Reuse a name from the SECTIONS line in your memory index; a new concise name creates a new section. Omit to use the kind default.' },
                    description: { type: 'string', description: 'One line (≤140 chars) stating WHEN this memory matters — it decides future relevance.' },
                    body: { type: 'string', description: 'The fact itself. feedback/project bodies end with **Why:** and **How to apply:** lines.' },
                    quote: { type: 'string', description: 'Optional but preferred: a short VERBATIM snippet (8–400 chars) of the trader\'s own message that states this fact. It is checked against that message — a fabricated quote refuses the write. Text seen only in a tool result, a fetched page or a third-party skill cannot be quoted, so it cannot be passed off as the trader\'s.' },
                },
                required: ['kind', 'description', 'body'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'read_memory',
            description:
                'Pull the FULL body of your user-memories by slug (the index only carries one-liners). Pass slug '
                + '"all" to list every entry with its body, or one or more slugs to read specific ones.',
            parameters: {
                type: 'object',
                properties: {
                    slugs: { type: 'array', items: { type: 'string' }, description: 'Entry slugs to read, or ["all"].' },
                },
                required: ['slugs'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'memory_read',
            description:
                'Read your memory about this user. With NO arguments it returns the full section-grouped index '
                + '(slug, section, description, updated stamp, version). With a `query` it runs ranked search over '
                + 'slug, title, description, aliases and body — use this when you do not know the slug. With '
                + '`section` or `kind` it filters. With `slugs` it pulls full bodies by name ("all" for every body). '
                + 'Every hit carries its slug, section, updatedAt and version, which is what memory_update needs.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Free text to rank against slug, title, description, aliases and body. Omit to list instead of search.' },
                    section: { type: 'string', description: 'Only rows in this display section, e.g. "Trading", "Risk".' },
                    kind: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'], description: 'Only rows of this provenance kind.' },
                    slugs: { type: 'array', items: { type: 'string' }, description: 'Pull full bodies for these slugs, or ["all"].' },
                    limit: { type: 'number', description: 'Max rows (default 12, max 200).' },
                    include_body: { type: 'boolean', description: 'With query/section/kind: include the full body in each hit (default false — the index line only).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'memory_update',
            description:
                'Edit an EXISTING memory. Requires the version from a memory_read in THIS conversation — a mismatch '
                + 'writes nothing and returns the current row so you can merge and retry. Modes: "replace" (body is the '
                + 'new whole text), "append" (body is a new paragraph; the old text is kept), "patch" (old_str occurs '
                + 'exactly once and is replaced by new_str — include enough surrounding text). Use this instead of '
                + 'memory_add when a row already covers the fact. Only pass the fields that changed.',
            parameters: {
                type: 'object',
                properties: {
                    slug: { type: 'string', description: 'The entry to edit.' },
                    if_version: { type: 'number', description: 'The version memory_read showed you. Required in practice: a mismatch refuses the write.' },
                    mode: { type: 'string', enum: ['replace', 'append', 'patch'], description: 'How the body changes.' },
                    body: { type: 'string', description: 'replace: the new body. append: the paragraph to add.' },
                    old_str: { type: 'string', description: 'patch: exact text to replace (must occur exactly once).' },
                    new_str: { type: 'string', description: 'patch: the replacement text.' },
                    title: { type: 'string', description: 'Optional new display title (2–5 words).' },
                    description: { type: 'string', description: 'Optional new one-line relevance description.' },
                    aliases: { type: 'array', items: { type: 'string' }, description: 'Optional replacement alias list (max 8).' },
                    section: { type: 'string', description: 'Optional new display section.' },
                },
                required: ['slug', 'mode'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'memory_add',
            description:
                'Save a NEW durable memory about this user. Refused when an existing row already says the same thing — '
                + 'the refusal names the slug to update with memory_update instead. Use memory_read first when you are '
                + 'not certain nothing covers it. Never store raw market data (a price, a funding rate, an indicator '
                + 'value); store the reasoning, and if a number must be kept give it a date and an expiry in the body. '
                + 'feedback/project bodies end with **Why:** and **How to apply:**.',
            parameters: {
                type: 'object',
                properties: {
                    kind: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'], description: 'Where the fact came from.' },
                    section: { type: 'string', description: 'Display section, e.g. "Trading", "Risk", "Instruments". Reuse a name from the index SECTIONS line.' },
                    title: { type: 'string', description: 'Short display title, 2–5 words.' },
                    description: { type: 'string', description: 'One line (≤140 chars) stating WHEN this memory matters — it decides future relevance.' },
                    body: { type: 'string', description: 'The fact itself (markdown).' },
                    aliases: { type: 'array', items: { type: 'string' }, description: 'Extra match words for search (max 8).' },
                    subject: { type: 'string', enum: ['profile', 'preference', 'topic', 'area', 'person'], description: 'What the fact is ABOUT (optional; derived from kind).' },
                    quote: { type: 'string', description: 'Preferred: a verbatim snippet (8–400 chars) of the trader\'s own message stating this. A fabricated quote refuses the write.' },
                },
                required: ['kind', 'description', 'body'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'memory_delete',
            description:
                'Soft-delete a memory that is wrong or no longer true; it stays restorable for 30 days. You may delete a '
                + 'row you authored at any time. A trader-authored row only when the trader explicitly asks in THIS turn. '
                + 'Stale memories are worse than none — delete, do not hedge.',
            parameters: {
                type: 'object',
                properties: {
                    slug: { type: 'string', description: 'The entry to delete.' },
                },
                required: ['slug'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'forget',
            description:
                'Soft-delete a user-memory that turned out to be wrong or is no longer true. Stale memories are '
                + 'worse than none — delete, don’t hedge. You may delete an entry you authored at any time; a '
                + 'trader-authored entry only when the trader explicitly asks to delete or forget it in THIS turn '
                + '(name the slug or a distinctive word of it). The row is restorable in Settings → Assistant '
                + 'memory for 30 days.',
            parameters: {
                type: 'object',
                properties: {
                    slug: { type: 'string', description: 'The entry slug to delete.' },
                },
                required: ['slug'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'memory',
            description:
                'Curate the two BOUNDED memory files: target "user" = USER.md (who the trader is: risk limits, preferred pairs/sessions, style, hard rules; cap 1,500 chars) and target "memory" = MEMORY.md (workflow corrections, tool quirks, standing reminders the trader gave you; cap 2,500 chars). Market lessons do NOT go here: your daily/weekly review writes them from the graded record (desk_rules list). Each operation: "add" (content becomes a dated ## [YYYY-MM-DD] entry), "patch" (old_text is replaced by content — old_text must occur exactly once), "remove" (delete old_text exactly once). A write that would overflow the cap is REFUSED with capacity_exceeded — patch or remove stale entries first; nothing is ever silently truncated. These files are HINTS about the trader, never live market data: do not store prices, funding, positions or one-conversation details here.',
            parameters: {
                type: 'object',
                properties: {
                    target: { type: 'string', enum: ['user', 'memory'], description: '"user" edits USER.md, "memory" edits MEMORY.md.' },
                    operations: {
                        type: 'array',
                        description: '1–8 operations, applied in order and atomically: one bad operation writes nothing.',
                        items: {
                            type: 'object',
                            properties: {
                                action: { type: 'string', enum: ['add', 'patch', 'remove'] },
                                old_text: { type: 'string', description: 'patch/remove: the exact existing text (must occur exactly once).' },
                                content: { type: 'string', description: 'add: the entry text. patch: the replacement text.' },
                            },
                            required: ['action'],
                            additionalProperties: false,
                        },
                    },
                },
                required: ['target', 'operations'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'session_search',
            description:
                'Search the trader\'s PAST CHAT SESSIONS (the dock transcripts) for what was already worked through — verbatim excerpts with the session title, ISO timestamp and the neighboring turns for context. Use when prior work on this coin, setup or question could change the answer ("what did we conclude about ETH last week?", "find where we discussed this funding spike"). You get exact quotes to cite, not a summary.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Free text; an exact phrase scores highest.' },
                    limit: { type: 'number', description: 'Max hits (default 5, max 20).' },
                    symbol: { type: 'string', description: 'Only sessions/turns about this instrument, e.g. ETHUSDT.' },
                    session_id: { type: 'string', description: 'Search one session only.' },
                    window: { type: 'number', description: 'Neighboring turns before/after each hit (0–3, default 1).' },
                },
                required: ['query'],
                additionalProperties: false,
            },
        },
    },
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
                'The trader\'s standing "whenever X, do Y" rules, run by the harness so they never depend on you remembering. Use when the trader says whenever / every time / each time / before every. action "create" arms one: kind price_cross (symbol, level, side above|below; fires when TWO 5m bars in a row close beyond the level — confirm "close" for one bar, "touch" for the first print, only when the trader asks for faster; "retest" wakes only after the break comes back to the level and closes away again, when the trader wants break-and-retest), funding (symbol, threshold_pct in percent, e.g. 0.05), session_open (session Asia|London|NewYork), session_sweep (symbol, session, side high|low — fires when price trades through that session\'s completed range), signal_resolved (symbol optional), before_commit (require_tool — the harness holds every emit_signal/present_trade until that tool ran this turn). instruction = what you must do when it fires, in the trader\'s words. Fires on the transition, never on a state that already held; 30-min cooldown; expires after days (default 14, max 60). "list" shows them; "remove" deletes one by id.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['create', 'list', 'remove'] },
                    kind: { type: 'string', enum: ['price_cross', 'funding', 'session_open', 'session_sweep', 'signal_resolved', 'before_commit'] },
                    symbol: { type: 'string' },
                    level: { type: 'number' },
                    side: { type: 'string', enum: ['above', 'below', 'high', 'low'] },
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
                'Change the harness you are running in, now. Only works when the trader enabled self-modification. kind:"knob" moves an open behavior knob (thinking effort, confirmed-skill library cap); it applies immediately and AUTO-REVERTS after 24h. kind:"prompt" writes a prompt OVERRIDE for one registered prompt id (target = the id, e.g. "analysis.master"); it applies now, does NOT auto-revert, and the ledger keeps the previous text for revert_self_change. kind:"setting" toggles Hybrid Intelligence or Desk Tools (target = "hybridIntelligence" or "deskToolsEnabled", value = a boolean); it RECORDS a proposal for the trader\'s confirmation card and NEVER toggles the setting itself. Risk settings, privacy switches, the memory off-switch and self-modification itself are blocked. Say why in one sentence.',
            parameters: {
                type: 'object',
                properties: {
                    kind: { type: 'string', enum: ['knob', 'prompt', 'setting'], description: 'Which surface you are changing' },
                    target: { type: 'string', description: 'kind "knob": knob name (e.g. "responseEffort"). kind "prompt": the registered prompt id (e.g. "analysis.master"). kind "setting": "hybridIntelligence" or "deskToolsEnabled".' },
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
    {
        type: 'function',
        function: {
            name: 'get_derivatives',
            description:
                'Live perpetual derivatives: funding rate, open interest, long/short ratios, taker buy/sell. Funding is a decimal fraction (0.0001 = 0.01%); openInterest is contracts and openInterestValue is USDT — quote the VALUE when you mean dollars. Use before sizing or calling crowded trades. Works for ANY symbol — scan another coin without the user switching charts.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_order_book',
            description:
                'Order-book depth: bid/ask walls and liquidity imbalance near price, plus the top-5 microstructure read (microprice = size-weighted mid, five-level depth imbalance) — LIVE-ONLY by nature, no historical depth, never a training feature. A REST snapshot cached up to ~5s (check `checkedAt`) -- recent liquidity, not a live stream, so never treat a wall as unmoved. Pass notional_usd to walk the L2 ladder for that size: expected VWAP fill, slippage bps and the worst level touched (refused when the book cannot absorb the size or the snapshot is stale). Use for entry/stop placement, sweep risk and sizing sanity. Works for ANY symbol — scan another coin without the user switching charts.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    notional_usd: { type: 'number', description: 'Optional USD order size to price against the L2 ladder (slippage/impact estimate). Buys walk the asks, sells the bids.' },
                    side: { type: 'string', enum: ['buy', 'sell'], description: 'Which side the order hits (default buy).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_liquidations',
            description:
                'Recent forced liquidations for the symbol. Use to judge cascade risk / stop hunts. Works for ANY symbol — scan another coin without the user switching charts.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_btc_context',
            description:
                'BTC dominance, dominance trend, and whether BTC sits on a major level. Required before trading alts. For BTC and ETH the response also carries the options context: Deribit\'s DVOL implied-volatility index vs the tape\'s realized volatility (the volatility risk premium) — refused cleanly for every other symbol and never blocking the dominance read.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Alt symbol being traded, e.g. SOLUSDT (default: the current chart symbol; BTC itself returns dominance only).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_market_packet',
            description:
                'Pull the FULL hybrid-intelligence packet for a symbol in one call: live price + 24h, code-calculated indicators across 15m/1h/4h/1d, regime + confluence, funding + derivatives sentiment, open interest, long/short + taker ratios, liquidation pressure, order-book walls, session, VWAP, Ichimoku, momentum, key levels, detected patterns and liquidity sweeps. Call it when you need everything the harness knows about a market at once instead of separate lookups.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Symbol to pull the packet for (default: the current chart symbol).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_all_timeframes',
            description:
                'The COMPLETE market compendium in one call — fetches 5m/15m/1h/4h/1d in parallel plus live microstructure (order book, funding, OI, liquidations). Returns compact per-timeframe digests (structure, EMA20/50, RSI14, MACD, ATR14, formations) with checkedAt & data_quality metadata; pass include_candles:true only if you need the raw last-8 OHLCV rows.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Symbol to pull (default: the current chart symbol).' },
                    include_candles: { type: 'boolean', description: 'Include raw last-8 OHLCV rows per timeframe (default false for compact digest).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_chart_view',
            description:
                'See everything displayed on the Trade chart RIGHT NOW: revision hash, price scale mode (linear/log), timeframe, live mark, forming & last closed candle, ATR14, active study readings, visible range, verdict levels, condensed order book walls, and evaluated User vs AI #D1..#Dn drawings (with exact projected prices, ATR distance, touches, and concrete fib prices). Pass if_revision from the Tier 0 manifest to short-circuit cleanly when unchanged (still returns fresh liveMark + formingCandle). Pass include_candles:true to fetch 60 raw OHLCV bars.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Override symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', description: 'Override timeframe, e.g. 15m or 1d (default: the chart\'s current interval).' },
                    if_revision: { type: 'string', description: 'Optional chartRevision from Tier 0 manifest; if unchanged on the active chart, returns { unchanged: true, revision, liveMark, formingCandle, checkedAt }.' },
                    include_candles: { type: 'boolean', description: 'Set true to fetch 60 raw OHLCV bars from the exchange instead of the compact live canvas view.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_chart_studies',
            description:
                'Read the VALUES ON THE CHART\'S LINES for a symbol: EMA(20)/EMA(200), Bollinger (mid/UB/LB), RSI(6)/(14)/(24), MACD/DIF/DEA, TSI + signal, ATR(14), session VWAP, CVD, the volume profile (POC/VAH/VAL), the session levels and the swing structure with its last BOS/CHoCH. These are the same numbers the trader sees drawn on the chart — computed from the same module and desk cores, never a second implementation. Call it when a study is on screen and you need its current reading.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Symbol to read (default: the chart\'s current symbol).' },
                    interval: { type: 'string', description: 'Timeframe, e.g. 15m or 1d (default: the chart\'s current interval).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_key_levels',
            description:
                'Compute the key levels for one symbol/timeframe in one call: nearest support and resistance (with source, strength and how many of the last bars actually tested each), daily pivots, Fibonacci, psychological round numbers and session VWAP — plus the session_levels frame: previous day/week/month high/low, today\'s and yesterday\'s session highs/lows (Asia/London/NY), round numbers, each with its ATR distance and touch count. The result includes a ready-to-publish `key-levels` fenced block — copy it verbatim at the end of your answer so the app renders the Key Levels card the user can toggle onto the chart (the R/S/VWAP ladder only; quote session_levels rows in prose, not in the fence). Call this whenever the question is "key levels", "where are the levels", or before naming prices the user may want drawn.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    interval: {
                        type: 'string',
                        enum: KLINE_INTERVALS_5M_TO_1D,
                        description: 'Timeframe the levels are computed from. Defaults to the chart interval, else 1h.',
                    },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'volume_profile',
            description:
                'Volume profile over one anchor window: POC, 70% value area (VAH/VAL), high/low-volume nodes, developing POC with migration direction, and where price sits vs value (inside/above/below) with ATR distances. Call before quoting a POC, a value area, or "price is above/below value" — never state a POC you did not read from this tool or the packet.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    anchor: {
                        type: 'string',
                        enum: ['session', 'day', 'week', 'visible', 'swing', 'custom'],
                        description: 'session = the current UTC day so far; day = the previous completed UTC day; week = the current UTC week; visible = the last 300 bars; swing = since the last major swing high; custom = from customTime.',
                    },
                    bins: { type: 'integer', description: 'Price bins (default 48, max 200).' },
                    custom_time: { type: 'integer', description: 'Anchor start as ms epoch — REQUIRED when anchor is "custom".' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'naked_pocs',
            description:
                'Prior sessions\' POCs that price has NOT revisited since ("naked" levels the auction often returns to). Each carries its ATR distance and side. Call before naming an untested level from memory.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    granularity: { type: 'string', enum: ['day', 'week'], description: 'Session size. Default day.' },
                    lookback: { type: 'integer', description: 'How many prior sessions to scan (default 5, max 20).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'vwap',
            description:
                'VWAP with volume-weighted ±1σ/±2σ bands, from an anchor: session open (UTC day), the last swing high/low, or a custom time. Reports which side of VWAP price closed on, bars since the last cross, and whether anchored participants are in profit or underwater (an ESTIMATE — candle aggregates, not positions).',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    anchor: {
                        type: 'string',
                        enum: ['session_open', 'swing_high', 'swing_low', 'custom'],
                        description: 'session_open = the UTC day open. Default session_open.',
                    },
                    custom_time: { type: 'integer', description: 'Anchor start as ms epoch — REQUIRED when anchor is "custom".' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'order_flow',
            description:
                'Candle-level order flow over a window: CVD, window net delta, buy/sell volume split, price-vs-CVD divergence, absorption/exhaustion events, SPOT-vs-PERP CVD divergence (aligned closed bars, classified spot_led / perp_chase / aligned / absorption_risk — refused when the spot market is missing or the bars do not align) and a VPIN toxicity read with its percentile (refused under 20 volume buckets). EVERY delta number here is an ESTIMATE from taker-buy volume per candle, not footprint. Call before claiming "buyers are absorbing" or "delta is diverging".',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_1H, description: 'Candle interval. Default 15m.' },
                    window: { type: 'integer', description: 'Bars in the divergence/delta window (default 20, max 60).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'effort_vs_result',
            description:
                'Wyckoff effort-vs-result read: each recent bar\'s volume vs its same-time-of-day average (rvol) against the spread it produced (ATR units) — drive, no-result (churn), effortless movement, climax — plus the volume-price correlation and any divergence. Call before claiming climax, absorption or "big volume did nothing".',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_15M_TO_4H, description: 'Bar interval. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'auction_state',
            description:
                'Today\'s auction structure: initial balance (00:00–01:00 UTC) width vs the last 10 days, open type (drive / test-drive / rejection-reverse / balanced), developing day type (trend / normal / neutral…), failed IB extensions, poor highs/lows, and the value-area rotation setup vs yesterday\'s value. Session convention is the UTC day. Call before describing "today is a trend day" or an initial-balance breakout.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_regime',
            description:
                'The market\'s regime on one timeframe as a STATE: trend/range/neutral (ADX + efficiency ratio, with a real neutral band and bars-in-state dwell) and separately compressed/normal/high volatility (ATR + Bollinger-bandwidth percentiles). Also carries the quant pack: Yang-Zhang volatility with its percentile (refused under 90 closed bars), BB-in-KC squeeze, NR7, ±1σ expected move, Hurst + Lo–MacKinlay variance ratios + trend-scanning t-stats (refused under 100 closed bars), and the Brooks bar-geometry flags (barbwire chop, reversal-overlap trap, EMA20 gap-bar streak, climax bar). Tag your decision with the returned regime_id. Call before any read whose meaning depends on regime — a breakout in compression and a breakout in a trend are different facts.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_15M_TO_1D, description: 'Timeframe. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'trade_math',
            description:
                'The plan\'s arithmetic, computed: planned R:R (nearest target ÷ stop, canonical), optional blended multi-TP gross/net R:R, round-trip cost in R and NET R:R after fees, break-even win rate, ATR-based position size for a risk % of equity (on the active chart interval or specified interval), and isolated-margin liquidation price (estimate). Refuses (marks inverted) a plan whose stop/target sit on the wrong sides. Call BEFORE presenting a trade — quote its numbers, not your own.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', description: 'ATR timeframe override (default: active chart interval, fallback 15m).' },
                    direction: { type: 'string', enum: ['Long', 'Short'] },
                    entry: { type: 'number' },
                    stop_loss: { type: 'number' },
                    take_profits: { type: 'array', items: { type: 'number' }, description: 'One or more target prices.' },
                    tp_weights: { type: 'array', items: { type: 'number' }, description: 'Optional scaling weights across take_profits (defaults to equal weights when ≥2 TPs).' },
                    equity_usd: { type: 'number', description: 'Account equity for sizing. Without it sizing returns unavailable — never a default.' },
                    risk_percent: { type: 'number', description: 'Risk as % of equity (default 1).' },
                    leverage: { type: 'number', description: 'Leverage for the liquidation estimate (default 10).' },
                    expected_hold_hours: { type: 'number', description: 'Optional expected holding time in hours. With the coin\'s current funding rate this quotes the funding drag in R (assuming the current 8h rate persists) and the minutes to the next 8h settlement.' },
                },
                required: ['direction', 'entry', 'stop_loss', 'take_profits'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'swing_structure',
            description:
                'Swing structure on one timeframe: the HH/HL/LH/LL pivot sequence, the last BOS or CHoCH (close beyond the last opposing swing, with its direction), the sequence trend, Fibonacci retracements from the ACTIVE swing with a confluence count per level, the Brooks bar-count pullback (H1–H4/L1–L4 with exact trigger and invalidation prices), blended 2/3-bar composite candles, and wick-inclusive ii/iii/ioi clusters with breakout triggers. Call before claiming "higher lows", "structure broke", or quoting a fib level.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_4H, description: 'Timeframe. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'liquidity',
            description:
                'Resting liquidity: equal highs/lows pools (with touch counts), sweep candidates (wick through a level, close back inside, with their status), UNTESTED swing extremes, and the next opposing liquidity pool above/below — all with ATR distances. Call before claiming "liquidity sits above" or "that high was swept".',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_4H, description: 'Timeframe. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'imbalances',
            description:
                'Fair value gaps with the state that matters: size in ATR, the creating candle\'s displacement, age, and fill state (untouched / partial / through-midpoint / filled), plus Al Brooks micro measuring gaps with their midpoint measured-move projections and tested status. Detection reuses the packet\'s own FVG detector. Order blocks are deliberately absent — weakest evidence, added last. Call before claiming "there\'s an unfilled gap below".',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_4H, description: 'Timeframe. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'sr_zones',
            description:
                'Support/resistance ZONES (clustered swing pivots, touch-counted, not single lines) plus the dealing-range state: range high/low/mid, where price sits in it, premium/discount/equilibrium verdict, width in ATR. Call before "price is in premium" or naming a supply/demand zone.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_15M_TO_4H, description: 'Timeframe. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'wyckoff_events',
            description:
                'Range detection and the spring/upthrust family: a range whose width qualifies (declared ATR cap), springs (sweep under the low, close back inside, VOLUME condition) and upthrusts at the top, signs of strength/weakness after an event. A spring without the volume condition is flagged low-confidence BY DESIGN — say "candidate", not "spring". Call before calling a spring, UTAD, or accumulation.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_15M_TO_4H, description: 'Timeframe. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'setup_base_rate',
            description:
                'The trader\'s OWN measured base rate for a setup type: wins/losses/sample over the matching journal rows, with a Wilson 95% interval and average R. Filter by coin/direction/family, and CONDITION on the decision-time regime or a scan_playbooks detector id when you need that bucket; a row without the recorded tag is excluded and the coverage count says how many. Refuses (says so) under 5 matching rows — no rate is quoted off a thin sample. Call before grading a setup as "this usually works". For the quick per-coin read with last outcome and worst lesson (no regime/playbook conditioning), call get_setup_history_stats.',
            parameters: {
                type: 'object',
                properties: {
                    coin: { type: 'string', description: 'Base coin filter, e.g. BTC (default: any).' },
                    direction: { type: 'string', enum: ['Long', 'Short'], description: 'Direction filter (default: any).' },
                    family: { type: 'string', description: 'Strategy-family filter (default: any).' },
                    regime: { type: 'string', description: 'Only rows whose decision-time regime matches, e.g. range:compressed — or one axis (compressed, range). Rows with no recorded regime are excluded and counted.' },
                    playbook: { type: 'string', enum: [...PLAYBOOK_IDS], description: 'Only plans tagged with this scan_playbooks detector id (present_trade stamps it).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'playbook_attribution',
            description:
                'Per-detector outcomes from the journal: for every scan_playbooks detector, how many LOGGED plans carried its tag, wins/losses, win rate with a Wilson 95% interval and average R. Under 5 closed plans a detector is marked thin (its raw sample still shows); the coverage block reports tagged vs untagged rows. This is NOT a detector fire count — scans are not persisted, so a match never presented has no row. Call it to answer "which of my setups actually win?" before promoting or dropping one.',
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
            name: 'risk_state',
            description:
                'The portfolio\'s risk state from the journal: open plans (each ~1R by convention) grouped by coin with a correlated-exposure flag, the realized-R drawdown traffic light for today and this week (declared thresholds), and the HALF-Kelly ceiling from the closed-R pool — refused under 20 closed trades. Advisory: for sizing and refusal decisions, not a P&L report. Call before sizing a position or a second correlated entry.',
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
            name: 'derivatives_state',
            description:
                'The full positioning read for one symbol in one call: the price/OI quadrant (new longs / new shorts / short covering / long liquidation) with OI change over 1h/4h/24h and PERSISTENCE-filtered OI-vs-price divergence; the funding state (current rate, percentile vs ~7 days of history, declared extreme floor, funding-vs-price divergence, time to settlement); the positioning snapshot (taker, top-trader, retail ratios, each labeled with or against trend — single 5m samples); and liquidation/OI intensity in declared bands. Assets without derivatives data return available:false — never invent OI, funding or positioning numbers.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'btc_relative',
            description:
                'The cross-market read: alt/BTC ratio with its z-score over the window and momentum, rolling correlation and beta vs BTC and ETH (computed on bar RETURNS), and the relative-strength rank within the declared majors set. Works for assets WITHOUT derivatives data. A stretched ratio (|z| ≥ 2) is a relative-value fact, not a timing signal.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    window: { type: 'integer', description: 'Window in 1h bars (default 30, max 100).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'scan_playbooks',
            description:
                'One call composes every structure read on the same tape into NAMED setup detectors: value-area rotation, failed IB extension, Wyckoff spring/UTAD (volume-conditioned only), liquidity sweep + structure shift, absorption reversal at a level, Holy-Grail trend pullback (ADX ≥ 30 at the 20 EMA), Turtle Soup (failed 20-bar breakout), VWAP reclaim/rejection. Each match carries side, confidence, an INVALIDATION price, and the evidence list — quote the evidence, verify with the underlying tools. A match is a TAG with receipts: it never sizes a trade and never vetoes one. No match is a reading, not a failure.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_15M_TO_4H, description: 'Timeframe for the structure reads. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'setup_replay',
            description:
                'Historical pattern micro-backtester ("npm test for Setups"): zero-lookahead OHLCV replay of a named playbook over closed candles with next-bar-open entries, conservative stop-before-target intrabar fills, non-overlapping trades, taker fee drag in R, Wilson 95% CI, and MFE/MAE medians. Refuses empirical claims when sampleCount < 5.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_1D, description: 'Candle interval to replay (default: active chart interval or 1h).' },
                    setup: { type: 'string', enum: [...REPLAY_SUPPORTED_SETUPS], description: 'Named deterministic setup detector to replay.' },
                    direction: { type: 'string', enum: ['Long', 'Short', 'both'], description: 'Filter simulated entries by side (default: both).' },
                    lookbackBars: { type: 'number', description: 'Historical closed candles to scan (clamped 200..1000, default 500).' },
                    stopAtrMult: { type: 'number', description: 'Initial stop distance in ATR(14) multiples (clamped 0.5..5.0, default 1.5).' },
                    targetR: { type: 'number', description: 'Target multiple in R (clamped 0.5..10.0, default 2.0).' },
                    maxHoldBars: { type: 'number', description: 'Timeout hold bars (clamped 5..200, default 48).' },
                },
                required: ['setup'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'divergences',
            description:
                'Deterministic, non-repainting regular and hidden bullish/bearish divergence detector across RSI(14), MACD(12,26,9) histogram, and CVD proxy. Uses strictly confirmed pivots (forming candle + trailing pivotRight bars excluded) and emits Unix-second pivotA/pivotB coordinates for draw_tool_levels.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_1D, description: 'Candle interval to scan (default: active chart interval or 1h).' },
                    pivotLeft: { type: 'number', description: 'Left-shoulder confirmation bars (clamped 2..10, default 3).' },
                    pivotRight: { type: 'number', description: 'Right-shoulder confirmation bars (clamped 2..10, default 3).' },
                    indicators: {
                        type: 'array',
                        items: { type: 'string', enum: ['rsi', 'macd', 'cvd'] },
                        description: 'Subset of indicators to scan (default: all three).',
                    },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'spot_vs_perp',
            description:
                'Compare Binance Spot (/api/v3/klines) vs. USDT-M Perp taker CVD, basis in bps, and flow regime (spot_absorption, perp_chasing, aligned_bull, aligned_bear, neutral). Gracefully discloses missing or delisted spot pairs.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any USDT-M perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_1D, description: 'Closed-bar comparison interval (default: active chart interval or 15m).' },
                    limit: { type: 'number', description: 'Number of aligned bars to inspect (20..200, default 60).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'scout_market',
            description:
                'Isolated read-only market scout subagent: scans up to 6 symbols across up to 2 intervals with per-symbol timeouts, combining regime, divergences, funding/OI, and spot_vs_perp flow into a ranked brief (<= 1,200 chars) without touching thread state.',
            parameters: {
                type: 'object',
                properties: {
                    symbols: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Symbols to scout (capped at 6; default BTCUSDT, ETHUSDT, SOLUSDT).',
                    },
                    intervals: {
                        type: 'array',
                        items: { type: 'string', enum: KLINE_INTERVALS_5M_TO_1D },
                        description: 'Timeframes to evaluate (capped at 2; default 15m, 1h).',
                    },
                    focus: { type: 'string', description: 'Optional bias/setup focus keyword to weight ranking.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'meta_label',
            description:
                'The advisory meta-label read for a concrete plan: TAKE / REDUCE (half size) / SKIP / NO_DATA with reasons — composed from the trader\'s own base rate for the setup type (with its Wilson interval vs the plan\'s break-even after costs), the drawdown traffic light, open-plan heat and correlated exposure, and the half-Kelly ceiling. Call it AFTER trade_math and BEFORE presenting a trade, and quote its verdict WITH its reasons — it informs the trader, it never refuses a card and never sizes by itself.',
            parameters: {
                type: 'object',
                properties: {
                    coin: { type: 'string', description: 'The base coin the plan trades, e.g. BTC (required — the base-rate key).' },
                    direction: { type: 'string', enum: ['Long', 'Short'] },
                    entry: { type: 'number' },
                    stop_loss: { type: 'number' },
                    take_profits: { type: 'array', items: { type: 'number' } },
                    regime_applies: { type: 'boolean', description: 'Whether the plan\'s regime matches the setup\'s claimed regime — omit when you cannot honestly say.' },
                },
                required: ['coin', 'direction', 'entry', 'stop_loss', 'take_profits'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_session_context',
            description:
                'Current trading session, kill zones, weekend/weekly-close flags, and timing warnings. Call when session risk matters.',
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
            name: 'get_price_snapshot',
            description:
                'Perp price + recent OHLCV summary for one timeframe. Use when hybrid data is missing a TF or you need a fresh print. Works for ANY symbol — scan another coin without the user switching charts.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    interval: {
                        type: 'string',
                        enum: KLINE_INTERVALS_ALL_INTRADAY_1D,
                        description: 'Candle interval. Default 1h. Unsupported intervals are rejected explicitly.',
                    },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_indicators',
            description:
                'On-demand technical studies for one symbol/timeframe. Ask for a named study when you need a read the hybrid snapshot does not carry (e.g. "is OBV diverging?", "what does Ichimoku say?"). The hybrid snapshot already includes the core set — do not request "core" to repeat it.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    interval: {
                        type: 'string',
                        enum: KLINE_INTERVALS_5M_TO_1D,
                        description: 'Candle interval. Default 1h.',
                    },
                    studies: {
                        type: 'array',
                        items: { type: 'string', enum: ['core', 'momentum', 'regime', 'volume', 'vwap', 'ichimoku', 'structure', 'taAverages', 'taBands', 'taOscillators', 'taTrend', 'taVolatility', 'taVolumeFlow', 'taOverlays'] },
                        description: 'Which studies to compute (up to 3 per call). "momentum"=ROC/momentum score/divergence, "regime"=ADX + trend-vs-reversion, "volume"=OBV/CVD/volume profile, "vwap", "ichimoku", "structure"=nearest support/resistance + daily pivots + Fibonacci + psychological levels. The "ta*" groups are the wider study catalogue: "taAverages"=HMA/ZLEMA/VIDYA/ALMA/LSMA/DEMA/TEMA/KAMA/VWMA, "taBands"=Donchian/SuperTrend/Kroll/Alligator, "taOscillators"=PPO/CMO/Connors RSI/Fisher/TSI/SMI/Schaff/Coppock/DPO/Ultimate/Elder Ray/TTM Squeeze, "taTrend"=Aroon/Vortex/bar state (whether the last bar of this interval expanded, swept or stayed inside the previous closed bar), "taVolatility"=historical vol/Chaikins vol/Mass/Ulcer/Choppiness, "taVolumeFlow"=Chaikin Oscillator/EoM/Klinger/PVI-NVI/PVT/VFI, "taOverlays"=pivots/ZigZag/Fractals.',
                    },
                },
                required: ['studies'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_setup_history_stats',
            description:
                'Your own logged track record for a setup type: sample size, win rate with its Wilson 95% interval, average R, last outcome, worst lesson. Use to check a claim like "this setup usually fails" against the journal before asserting it. For the sample-conditioned rate the signal loop measures (regime/playbook filters, refuses thin samples), call setup_base_rate instead.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    direction: { type: 'string', enum: ['Long', 'Short', 'Neutral'], description: 'Trade direction to filter by.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_trade_log',
            description:
                'The journal itself, oldest-first: one compact row per logged trade with the ISO time it was logged, outcome, PnL in the unit actually captured ($ or leveraged %), price-measured R, the strategy named at analysis time and any discipline tags. Use it to browse WHAT YOU ACTUALLY DID rather than an aggregate of it — "how have my last ten trades gone", "every loss on SOL this month", "was I overtrading last week". Aggregates for one setup type are get_setup_history_stats.',
            parameters: {
                type: 'object',
                properties: {
                    limit: { type: 'integer', description: 'Most recent rows to return, 1-50 (default 20).' },
                    coin: { type: 'string', description: 'Base coin, e.g. BTC or BTCUSDT. Omit for the whole journal.' },
                    outcome: { type: 'string', enum: ['WIN', 'LOSS', 'PENDING', 'ENTRY_NOT_HIT', 'SKIPPED'], description: 'Only rows with this outcome.' },
                    strategy: { type: 'string', description: 'Substring of the strategy named at analysis time, or an exact strategy family.' },
                    since: { type: 'string', description: 'ISO date or datetime — only trades LOGGED at or after it, e.g. 2026-10-01.' },
                    records: { type: 'boolean', description: 'Return full journal records (default 5, max 20) instead of one-line rows: plan id, both timestamps, entry/stop/targets, R with its cost siblings, excursions, models used, notes.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'ask_user_input',
            description:
                'STOP and ask the trader 1-3 short questions with tappable options, then continue with their answer. The turn suspends — nothing runs while it waits (up to ~4 minutes), and the trader can cancel. Use it when a decision is genuinely theirs and a wrong guess would change the analysis: which account or size, whether a risk level is acceptable, which of two setups they mean. Do NOT use it to stall, to confirm what you were already told, or for anything you could look up with another tool.',
            parameters: {
                type: 'object',
                properties: {
                    questions: {
                        type: 'array',
                        description: '1-3 questions, each with its own id.',
                        items: {
                            type: 'object',
                            properties: {
                                id: { type: 'string', description: 'Stable id, e.g. q1.' },
                                question: { type: 'string', description: 'One short sentence, trader-facing.' },
                                options: {
                                    type: 'array',
                                    description: '2-4 tappable answers.',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            id: { type: 'string' },
                                            label: { type: 'string', description: 'What the trader reads on the button.' },
                                        },
                                        required: ['id', 'label'],
                                    },
                                },
                                allowText: { type: 'boolean', description: 'Also accept free text (implied when there are no options).' },
                            },
                            required: ['id', 'question'],
                        },
                    },
                },
                required: ['questions'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'recall',
            description:
                'Search your own trading notebook - lessons learned, skill procedures, and similar past trades for a setup. Use when you suspect prior experience with this coin/setup or need your own loss history before arguing a stance.',
            parameters: {
                type: 'object',
                properties: {
                    topic: {
                        type: 'string',
                        description: 'Setup topic, e.g. "BTC long", "ETH short liquidity sweep".',
                    },
                },
                required: ['topic'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'memory_search_sessions',
            description:
                'Full-text search over your PAST SESSIONS — the things that were actually said and concluded here. Use it when a fact you need was discussed rather than stored: "what did we decide about BTC shorts last week", "where did I explain my scaling rule". Searches every stored message in every conversation on every platform; results carry the session title, date and a short excerpt. Use memory_read instead when you want a durable FACT rather than the conversation it came from.',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'What to look for, e.g. "BTC short fakeout", "funding squeeze ETH", "range high rejection".',
                    },
                    limit: { type: 'number', description: 'Max excerpts (default 8, max 30).' },
                    since: { type: 'string', description: 'Only sessions on or after this date (ISO, e.g. "2026-11-01").' },
                    until: { type: 'string', description: 'Only sessions on or before this date (ISO).' },
                },
                required: ['query'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'recall_chat',
            description:
                'Search your past analysis sessions - prior debates, verdicts, and reasoning stored in this app. Use when the current setup resembles something discussed before ("we debated BTC shorts last week") or when prior conclusions could inform your stance. Returns matched excerpts with session titles and dates.',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'What to look for, e.g. "BTC short fakeout", "funding squeeze ETH", "range high rejection".',
                    },
                },
                required: ['query'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'scan_setups',
            description:
                'Run the strategy-book setup scanner against live candles: range breakouts/fades, pin bars, inside-bar resolutions, gap classes '
                + '(breakaway/runaway/exhaustion, filled or not), RSI divergences, Bollinger band plays, trend-pullback second entries and failed '
                + 'breakouts — each LIVE setup comes back with its evidence and the library skills that speak to it. Call this when the user asks '
                + 'whether anything is setting up, or before deciding a trade direction, so your read is grounded in what the tape actually shows. Works for ANY symbol — scan another coin without the user switching charts.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    interval: { type: 'string', description: 'Timeframe, e.g. 15m (default: the chart\'s current interval).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'scan_confluence',
            description: 'Composite watchlist scan (ONE call, ONE turn): for up to 8 symbols x 3 timeframes, fetch live candles and return a RANKED multi-timeframe confluence summary (trend-bias agreement + code-detected setups). Use it when the trader asks to scan a watchlist, compare coins, or find what agrees across timeframes — instead of N separate get_market_packet calls. Results are ranked best-first; raw per-pair detail spills to the tool artifact store. When NOT to use: a single-symbol deep-dive (use get_market_packet / scan_setups), or a repeat scan this turn (the ranked rows are already above).',
            parameters: {
                type: 'object',
                properties: {
                    symbols: { type: 'array', items: { type: 'string' }, description: 'Perp symbols to scan, e.g. ["BTCUSDT","ETHUSDT","SOLUSDT"] (1-8; extra entries are dropped).' },
                    timeframes: { type: 'array', items: { type: 'string' }, description: 'Timeframes to agree on, e.g. ["15m","1h","4h"] (1-3; default: the chart interval).' },
                },
                required: ['symbols'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'project_future_price',
            description:
                'Show POSSIBLE future price paths for a coin: a deterministic ATR cone (base / bull / bear) projected from the recent candles over the next N bars, with the trend read and per-bar drift. Use when the user asks where price could go, what the upside/downside room looks like, or whether a target is within a normal excursion. This is a statistical cone, NOT a prediction — quote it as possibilities with the uncertainty, never as a forecast. One call per coin per turn is enough.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    interval: { type: 'string', description: 'Timeframe, e.g. 15m (default: the chart\'s current interval).' },
                    horizon_bars: { type: 'number', description: 'How many bars ahead to project, 1–96 (default 24).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'run_screener',
            description:
                'Scan the WHOLE USDT-perp market at once (top coins by 24h volume): price, 24h change, RSI(14) on 15m, EMA trend regime, the trader\'s own logged W/L for each coin, and LIVE strategy-book setups (range breakouts, pin bars, inside bars, gaps, divergences, failed breakouts). Use to find candidates across the market without the user switching charts — then drill into a coin with get_market_packet or get_chart_view.',
            parameters: {
                type: 'object',
                properties: {
                    top: { type: 'number', description: 'How many top-volume coins to scan, 5–30 (default 15).' },
                    setupsOnly: { type: 'boolean', description: 'Only return coins with at least one live setup detected (default false).' },
                    sort: { type: 'string', enum: ['volume', 'movers', 'setups'], description: 'Row order: volume (default), biggest 24h movers first, or most setups first.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'find_best_setups',
            description:
                'Scan the WHOLE USDT-perp market and RANK the best LIVE trade setups. It runs the market '
                + 'screener (top coins by 24h volume, 15m RSI/EMA regime, the strategy-book setup detectors '
                + 'and your own logged W/L for each coin), then scores every coin by measured confluence '
                + 'and returns the top candidates with a reason printed for every point. '
                + `Score = ${SCORE_FORMULA} `
                + 'This is NOT a probability, a win rate or a trade plan: no entry, stop or target is implied, '
                + 'and a quiet market honestly returns NO candidates. Use when the trader asks for the best '
                + 'setups, "what should I look at", or wants the market shortlisted. Then read one coin with '
                + 'get_market_packet (passing its symbol) before naming any level, or put it on the chart '
                + 'with switch_chart_symbol.',
            parameters: {
                type: 'object',
                properties: {
                    top: { type: 'number', description: 'How many top-volume coins to scan, 10-100 (default 40; a wider sweep is slower and may not finish inside the tool deadline).' },
                    limit: { type: 'number', description: 'How many ranked candidates to return, 1-20 (default 8).' },
                    minScore: { type: 'number', description: 'Minimum confluence score, 0-30 (default 3). Raise it for a stricter shortlist; lowering it on a thin market is a decision you must name.' },
                    direction: { type: 'string', enum: ['any', 'long', 'short'], description: 'Keep only one side (default any).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'switch_chart_symbol',
            description:
                'Switch the trader\'s LIVE CHART to another coin. Writes the instrument into the shared chat '
                + 'session, so the Analyze chart, the Agents composer and the shell\'s instrument label all '
                + 'move together. Places NO order, writes NO journal row and runs NO analysis. Accepts a base '
                + '("ETH") or a pair ("ETHUSDT", "ETH/USDT"); only TRADING USDT perpetuals are accepted, '
                + 'checked against the live exchange universe when the feed answers. Use after find_best_setups '
                + 'or run_screener to put a candidate in front of the trader, or when they ask to "look at '
                + 'ETH", "switch the chart" or "show me SOL". IMPORTANT: this turn\'s default symbol is still '
                + 'the OLD coin — pass the new symbol EXPLICITLY to every market tool you call afterwards.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'The coin to show, e.g. ETHUSDT or ETH (required).' },
                },
                required: ['symbol'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'run_monte_carlo',
            description:
                'Run a Monte Carlo simulation on a CONCRETE trade setup you state (direction, entry, stop loss, 1–3 take profits): win rate, expected value per trade, TP/SL outcome probabilities, PnL percentile range, and — with account args — 100-trade drawdown/ruin risk and Kelly-optimal size. Use when the user asks about the odds of a plan, whether a risk/reward holds up, or before calling a setup high-probability. Levels are ABSOLUTE prices, not percentages.',
            parameters: {
                type: 'object',
                properties: {
                    direction: { type: 'string', enum: ['long', 'short'], description: 'Trade direction (buy = long, sell = short).' },
                    entry: { type: 'number', description: 'Entry price (absolute).' },
                    stop_loss: { type: 'number', description: 'Stop-loss price (absolute; below entry for long, above for short).' },
                    take_profits: {
                        type: 'array',
                        items: { type: 'number' },
                        description: '1–3 take-profit prices (absolute; above entry for long, below for short).',
                    },
                    atr: { type: 'number', description: 'ATR in PRICE units (e.g. 2.5, not 2.5%). Omit it and the app MEASURES ATR14 from the tape; a call that cannot be measured is refused, not simulated on an assumption. Supply it only to override the measurement (the receipt names a caller-supplied ATR).' },
                    symbol: { type: 'string', description: 'Perp symbol, e.g. ETHUSDT (default: the current chart symbol; label only).' },
                    timeframe: { type: 'string', description: 'Timeframe label, e.g. 1h (default: the chart\'s current interval).' },
                    num_simulations: { type: 'number', description: 'Simulation count, 100–5000 (default 1000).' },
                    max_steps: { type: 'number', description: 'Max candles per path before timeout, 10–1000 (default 100).' },
                    account_balance: { type: 'number', description: 'With position_size AND leverage: account balance for the 100-trade ruin-risk run.' },
                    position_size: { type: 'number', description: 'With account_balance AND leverage: size per trade in account currency.' },
                    leverage: { type: 'number', description: 'With account_balance AND position_size: leverage multiplier.' },
                },
                required: ['direction', 'entry', 'stop_loss', 'take_profits'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'emit_signal',
            description:
                'Emit a SIGNAL: a direction, entry, stop, target and expiry the harness records and later settles against the tape (OKX candles with a Binance cross-check). This places no trade and creates no journal row; the trader sees it in Journal → Signals.\n\n'
                + 'Emit checklist — every item must come from the packet or a tool result, never from memory:\n'
                + '1. STRUCTURE: which timeframe leads, and whether the higher timeframes agree or contradict.\n'
                + '2. LEVELS: the exact entry, the invalidation (stop) and the target — prices that exist on the chart you were shown.\n'
                + '3. DERIVATIVES: whether funding and open interest support or oppose the direction.\n'
                + '4. SESSION/CATALYST: what can move price inside the expiry before it is out of date.\n\n'
                + 'Signal rules: emit LONG when structure, the nearest level and derivatives agree upward and the target is at least 1R past the stop; emit SHORT on the mirror; emit NOTHING when the read rests on an absent fact — a missing packet, a stale price, a level you invented. "No signal" is a decision, not a failure.\n\n'
                + 'Conviction: rate the EVIDENCE you were shown on the rubric in the conviction parameter — never the outcome you hope for. If you cannot name which rubric level the evidence reaches, do not emit.',
            parameters: {
                type: 'object',
                properties: {
                    coin: { type: 'string', description: 'Instrument, e.g. BTCUSDT (default: the chart symbol).' },
                    direction: { type: 'string', enum: ['Long', 'Short'] },
                    entry: { type: 'number', description: 'Entry price.' },
                    stop: { type: 'number', description: 'Stop price (below entry for Long, above for Short).' },
                    target: { type: 'number', description: 'Target price.' },
                    expiresInMinutes: { type: 'number', description: 'How long the call stays live: 15-1440 minutes.' },
                    thesis: { type: 'string', description: 'One sentence on what the call rests on.' },
                    trigger: { type: 'string', description: 'The condition that arms the entry, as the trader would watch for it, e.g. "15m close back above 99,500 after the sweep". Omit when the entry is a plain resting limit.' },
                    evidence: { type: 'array', items: { type: 'string' }, description: 'The readings, levels or tool results behind it (1-8).' },
                    conviction: {
                        type: 'integer',
                        enum: [1, 2, 3, 4],
                        description: 'How strong the EVIDENCE is, on this rubric: '
                            + '1 = one timeframe leans, the levels are untested and the derivatives read is neutral or absent; '
                            + '2 = structure and one confirming level agree, derivatives neutral; '
                            + '3 = structure, levels and derivatives all agree and no higher timeframe opposes; '
                            + '4 = the whole checklist agrees AND the invalidation is a defined, near level — the call is falsifiable within the expiry. '
                            + 'Rate the evidence, never your confidence in the outcome.',
                    },
                },
                required: ['direction', 'entry', 'stop', 'target', 'expiresInMinutes', 'thesis', 'evidence'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'repo_read',
            description:
                'Read a file from August\'s OWN checkout — the dev checkout (AUGUSTTRADING_REPO) or the installed app\'s self-hosted clone. Omit path to list the root; repo_read with no checkout returns repo:info. Sandboxed to the repo — node_modules, .git, dist, .env and binaries are refused. Read before repo_edit.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Repo-relative path, e.g. src/services/signals/signalService.ts. Omit to list the root.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'repo_edit',
            description:
                'Replace ONE text file in August\'s OWN checkout with the full new content (the dev checkout, or the installed app\'s self-hosted clone). Read the file first. Every write checkpoints the previous bytes under .august-checkpoints; call repo_apply to typecheck (dev) or build and reload (installed) before telling the trader it works. Use this when the trader asks you to change how August itself behaves. It runs only while the trader has self-modification switched on (Settings → Usage); with that switch OFF this call is refused and says so.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Repo-relative file path to replace.' },
                    content: { type: 'string', description: 'The COMPLETE new file content (not a diff; empty content is refused).' },
                },
                required: ['path', 'content'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'repo_apply',
            description:
                'Apply and prove the current source of August\'s checkout. In dev it runs the typecheck gate; in the installed self-hosted app it runs the build and reloads the window onto it. Returns ok plus the tail of the output. A failure means the edit is not applied — fix it, do not report success. Refused while the self-modification switch is OFF.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'repo_setup',
            description:
                'INSTALLED APP ONLY, one time: clone the owner-configured August repository (AUGUSTTRADING_CLONE_URL) into the app data folder, install dependencies, build it, and switch the window onto that build. This is what makes the app self-hosted like a Hermes install. Takes minutes. It takes NO arguments — the URL is configured by the owner, never by the model.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'correct_trade_outcome',
            description:
                'Propose a CORRECTION to one journal row\'s settlement — its outcome (win/loss) and/or its PnL. Use when the record is wrong: a row still pending that actually resolved, a PnL that contradicts the fill, a settled row whose outcome is backwards. The proposal is shown to the trader as a card and NOTHING changes until they confirm it — this call records a proposal, it does not write the row. Take the trade id from get_trade_log; never invent one. State the reason: it is printed on the card.',
            parameters: {
                type: 'object',
                properties: {
                    tradeId: { type: 'string', description: 'The journal row id, exactly as get_trade_log returned it.' },
                    outcome: { type: 'string', enum: ['WIN', 'LOSS'], description: 'The outcome you say is right. Omit to leave the outcome alone.' },
                    pnlAmount: { type: 'number', description: 'Corrected PnL in the row\'s own captured unit ($, or leveraged %).' },
                    pnlPercent: { type: 'number', description: 'Corrected PnL as a percentage, when the row carries one.' },
                    correctedEntry: { type: 'number', description: 'The entry price the tape shows — for a row logged at a price the fill contradicts, or an entry the tracker missed.' },
                    reason: { type: 'string', description: 'Why the record is wrong — printed on the confirmation card.' },
                },
                required: ['tradeId', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'update_trade',
            description:
                'GATED. Propose moving the entry, the stop or the targets on a plan the trader has ARMED, or on a trade logged from one. Take the planId from the armed-plan list in this conversation — never from memory, and never invent one. Nothing moves on the chart or in the journal until the trader confirms the card: this call RECORDS a proposal, and the reason is printed on that card. Pass only the fields that change.',
            parameters: {
                type: 'object',
                properties: {
                    planId: { type: 'string', description: 'The armed plan id exactly as the conversation lists it.' },
                    entry: { type: 'number', description: 'New entry price.' },
                    stopLoss: { type: 'number', description: 'New stop-loss price.' },
                    takeProfits: { type: 'array', items: { type: 'number' }, description: 'Replacement targets, in order (1-5).' },
                    reason: { type: 'string', description: 'Why this level moved — shown on the confirmation card and kept in the record.' },
                },
                required: ['planId', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'close_trade',
            description:
                'GATED. Propose closing an armed plan, or a trade already logged from one. The position and its journal row stay open until the trader confirms the card — this call records the proposal and nothing else. Give the reason: it goes on the card and into the record.',
            parameters: {
                type: 'object',
                properties: {
                    planId: { type: 'string', description: 'The armed plan id exactly as the conversation lists it.' },
                    reason: { type: 'string', description: 'Why it is being closed — shown on the confirmation card and kept in the record.' },
                },
                required: ['planId', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'run_review',
            description:
                'Run a review and put its findings into this conversation as chat turns: weekly or monthly over the journal, or one trade\'s post-mortem. READ-ONLY on the notebook, risk settings and journal rows — it records ONE candidate lesson per trade review (a single trade is never a rule) and prunes expired learned rules, and changes no journal row. Pass tradeId for scope "trade".',
            parameters: {
                type: 'object',
                properties: {
                    scope: { type: 'string', enum: ['weekly', 'monthly', 'trade'], description: 'What to review.' },
                    tradeId: { type: 'string', description: 'Required for scope "trade": the journal row to review.' },
                },
                required: ['scope'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'propose_risk_change',
            description:
                'GATED. Propose changing ONE risk limit or the session-guard preset: risk per trade (%), default leverage, the minimum-edge floor (R), the daily-loss limit (%), the max trades per day, or the guard preset. Nothing changes on this call — it RECORDS a proposal the trader confirms on a card. Tightening a limit confirms in one tap; LOOSENING one prints the before/after and needs the trader to confirm it explicitly. The current value is stamped onto the card automatically — state the reason, not the old number.',
            parameters: {
                type: 'object',
                properties: {
                    target: {
                        type: 'string',
                        enum: ['riskPercent', 'defaultLeverage', 'minEdgeR', 'guardDailyLossPct', 'guardMaxTradesPerDay', 'guardStreakPause', 'guardPostLossCooldownMin', 'guardPreset'],
                        description: 'Which limit to change.',
                    },
                    value: {
                        type: ['number', 'string'],
                        description: 'The proposed new value. Numbers for every limit; for guardPreset the string "default" (tight) or "ftmo" (loose).',
                    },
                    reason: { type: 'string', description: 'Why the limit should move — printed on the confirmation card and kept in the record.' },
                },
                required: ['target', 'value', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'propose_ai_setting_change',
            description:
                'GATED. Propose toggling one AI-behavior capability: Hybrid Intelligence (live market data in the prompt) or Desk Tools (live desk calls before the brief). Nothing changes on this call — it RECORDS a proposal the trader confirms on a monochrome card. Turning a capability OFF tightens and confirms in one tap; turning it ON prints the before/after and needs an explicit second confirm. The current value is stamped onto the card automatically — state the reason, not the old value.',
            parameters: {
                type: 'object',
                properties: {
                    target: {
                        type: 'string',
                        enum: ['hybridIntelligence', 'deskToolsEnabled'],
                        description: 'Which capability to toggle.',
                    },
                    value: { type: 'boolean', description: 'true to turn the capability ON, false to turn it OFF.' },
                    reason: { type: 'string', description: 'Why the capability should move — printed on the confirmation card and kept in the record.' },
                },
                required: ['target', 'value', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'propose_strategy_activation',
            description:
                'GATED. Propose ACTIVATING or RETIRING one strategy plan: activate puts the plan\'s rules in front of every seat from the next turn (it joins the active-strategies context); retire takes them out (the record stays for evidence). Nothing changes on this call — it RECORDS a proposal the trader confirms on a card. The plan\'s current status is stamped onto the card automatically — state the reason, not the old status. Slugs come from get_notebook_map (the strategies folder).',
            parameters: {
                type: 'object',
                properties: {
                    slug: { type: 'string', description: 'The plan\'s slug (its notebook file name without .md), e.g. "btc-range-reclaim".' },
                    action: { type: 'string', enum: ['activate', 'retire'], description: 'What to do with the plan.' },
                    reason: { type: 'string', description: 'Why the plan should move — printed on the confirmation card and kept in the record.' },
                },
                required: ['slug', 'action', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'propose_session_plan',
            description:
                'GATED. Propose the PLAN FOR THE SESSION: the focus pairs, the bias, the invalidation conditions, and how many trades and how much R may be risked. Nothing is active on this call — it RECORDS a proposal the trader confirms on a card. State a reason the trader can read; the desk never activates a plan itself.',
            parameters: {
                type: 'object',
                properties: {
                    focusPairs: { type: 'array', items: { type: 'string' }, description: 'One or more instruments to watch this session.' },
                    sessionBias: { type: 'string', enum: ['Long', 'Short', 'Neutral', 'Selective'], description: 'The directional bias for the session.' },
                    invalidations: { type: 'array', items: { type: 'string' }, description: 'What would prove the read wrong.' },
                    maxTrades: { type: 'integer', description: 'Maximum trades allowed this session, 1-20.' },
                    maxLossR: { type: 'number', description: 'Maximum total loss allowed this session, in R, 0.5-10.' },
                    notes: { type: 'string', description: 'Optional short note shown on the card.' },
                    dateKey: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Optional session date this plan bounds (YYYY-MM-DD); defaults to today.' },
                    reason: { type: 'string', description: 'Why this plan — printed on the card and kept in the record.' },
                },
                required: ['focusPairs', 'sessionBias', 'invalidations', 'maxTrades', 'maxLossR', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'propose_rule_change',
            description:
                'GATED. Propose promoting a candidate lesson into a TRADING RULE. Refused unless at least TWO distinct trades support it and the when/action use only facts knowable at entry — information visible only after resolution (outcome, MAE/MFE, a stop touched then reversed) is hindsight and is refused. Nothing changes on this call: it RECORDS a proposal the trader confirms on a card. The rule expires automatically after its TTL in days or new trades.',
            parameters: {
                type: 'object',
                properties: {
                    patternKey: { type: 'string', description: 'Stable key for the recurring pattern this rule addresses.' },
                    title: { type: 'string', description: 'Short title for the rule.' },
                    when: { type: 'string', description: 'The entry-time condition, using only facts knowable before entry.' },
                    action: { type: 'string', description: 'What to do when the condition recurs.' },
                    direction: { type: 'string', enum: ['tighten', 'loosen'], description: 'Does this tighten or loosen discipline? Loosening needs a second confirm.' },
                    quadrant: {
                        type: 'string',
                        enum: ['good_call_good_luck', 'good_call_bad_luck', 'bad_call_good_luck', 'bad_call_bad_luck'],
                        description: 'The review quadrant this lesson came from.',
                    },
                    knowableAtEntry: { type: 'array', items: { type: 'string' }, description: 'Facts available before entry — the only evidence a rule may use.' },
                    visibleOnlyAfterResolution: { type: 'array', items: { type: 'string' }, description: 'Facts excluded from the rule; shown on the card as excluded.' },
                    tradeIds: { type: 'array', items: { type: 'string' }, description: 'Distinct journal trade ids supporting the rule (>= 2).' },
                    reason: { type: 'string', description: 'Why this rule should be promoted.' },
                    ttlDays: { type: 'integer', description: 'Optional expiry in days (default 14).' },
                    ttlTrades: { type: 'integer', description: 'Optional expiry in new trades (default 20).' },
                },
                required: ['patternKey', 'when', 'action', 'direction', 'quadrant', 'knowableAtEntry', 'visibleOnlyAfterResolution', 'tradeIds', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'refresh_journal_review',
            description:
                'Re-run the journal AI review (pattern memory, confluence, per-model attribution, insights) from the current trade log — the same synthesis that runs automatically after every logged trade. Use when the trader asks for a fresh read of their own record, or after a correction, without making them press the regenerate button in the Journal section. The refreshed synthesis lands in the Journal; this tool writes no rows and settles nothing.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'paper_account',
            description:
                'READ-ONLY snapshot of the LOCAL simulated paper account: equity, cash, free margin, unrealized PnL, realized PnL today, daily drawdown %, kill-switch state, open positions, pending limits and risk limits. Nothing here is a real exchange balance — August holds no keys and places no orders. Returns zero state change.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'paper_order',
            description:
                'Place ONE order in the LOCAL simulated paper broker. Actions: open_market, open_limit, modify_sl_tp, close, cancel — nothing else. The broker fills from public L2 depth (or a flagged conservative fallback), charges maker 0.02%/taker 0.05% on full notional, enforces a 1% risk cap, 10x leverage cap, 3 concurrent positions and a 3% daily drawdown kill-switch, and refuses any violation with a structured receipt and ZERO state change. You CANNOT edit equity, risk caps, closed trades or reset the account — only the trader can, in Settings. A mere limit touch never fills; liquidation needs a MARK-price breach. Use paper_account first to size against live equity. This is a simulation, never a real execution.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['open_market', 'open_limit', 'modify_sl_tp', 'close', 'cancel'], description: 'The one operation to perform.' },
                    symbol: { type: 'string', description: 'USDT perpetual symbol, e.g. BTCUSDT. Validated against the live universe.' },
                    side: { type: 'string', enum: ['long', 'short'], description: 'Direction for open_market / open_limit.' },
                    risk_pct: { type: 'number', description: 'Percent of paper equity to risk at the stop. Cannot exceed the 1% cap.' },
                    notional_usd: { type: 'number', description: 'Gross USD notional. Alternative to risk_pct; still checked against the risk cap.' },
                    leverage: { type: 'integer', description: 'Isolated leverage, 1 to the configured cap (default 10).' },
                    entry_price: { type: 'number', description: 'Reference entry for market orders, or the exact resting price for open_limit.' },
                    stop_loss: { type: 'number', description: 'Required on entries. Must be below entry for long, above for short.' },
                    take_profits: { type: 'array', items: { type: 'number' }, description: 'Optional resting maker targets, on the correct side of entry.' },
                    position_id: { type: 'string', description: 'Required for modify_sl_tp and close.' },
                    order_id: { type: 'string', description: 'Required for cancel.' },
                    skill_slug: { type: 'string', description: 'Optional playbook attribution carried into the settled journal row.' },
                    thesis: { type: 'string', description: 'Optional reason for the order, carried into the settled journal row.' },
                },
                required: ['action', 'symbol'],
                additionalProperties: false,
            },
        },
    },
];



/**
 * The tools every desk turn carries on the wire.
 *
 * The full catalog is 52k characters of JSON schema — ~13k tokens — re-sent on
 * every round of a turn (up to 8). Most of it serves calls a turn rarely makes
 * (goal authoring, skill proposals, the self-change ledger). These are the
 * tools a turn actually reaches for: the market reads every answer is grounded
 * in, the notebook lookup, web search, the human question, and the stored-result
 * reader. Everything else is one `load_tools` call away, listed by name and one
 * line in the catalogue the system prompt carries.
 *
 * A tool added here is paid for on EVERY round; a tool left out costs one round
 * only when a turn needs it. `check:contracts` pins that every name is real.
 */
/**
 * Legacy overlapping memory / search / skill tool names kept strictly as silent
 * backward-compatible dispatch aliases. Never offered on Turn 1 or advertised in
 * `TOOL CATALOGUE` so the model sees a single canonical surface per concern.
 */
export const SILENT_LEGACY_TOOL_ALIASES: ReadonlySet<string> = new Set([
    'remember',
    'read_memory',
    'forget',
    'recall',
    'recall_chat',
    'memory_search_sessions',
    'skill_write',
]);

/**
 * Chart-action tools kept immediately available on Turn 1 when canvas/surface
 * actions are wired. Secondary chart utilities (`draw_detected`, `wake_me`,
 * `cancel_watch`, `set_chart_timeframe`, `toggle_chart_study`) defer behind
 * `load_tools` alongside the extended market structure suite.
 */
export const INITIAL_CHART_ACTION_NAMES: ReadonlySet<string> = new Set([
    'draw_on_chart',
    'draw_tool_levels',
    'mark_trade_levels',
    'present_trade',
    'decline_trade',
    'watch_price',
    'inspect_chart_image',
]);

export const INITIAL_DESK_TOOL_NAMES: readonly string[] = [
    'get_market_packet',
    'get_chart_view',
    'get_key_levels',
    'read_tool_output',
    'skill_view',
    'emit_signal',
    'ask_user_input',
    'find_best_setups',
    'switch_chart_symbol',
    'trade_math',
    'memory_add',
    'memory_update',
    'memory',
    'session_search',
    'skill_manage',
    'update_plan',
    'paper_account',
    'paper_order',
];

/** A standing before_commit trigger whose tool has not run this turn holds
 *  the commit with the trader's own words. Never throws. */
export const LOAD_TOOLS_DEFINITION: DeskToolDefinition = {
    type: 'function',
    function: {
        name: 'load_tools',
        description:
            'Load tools that are not on this turn yet. Pass exact names from the TOOL CATALOGUE block in your instructions; their schemas arrive on the next round, then you can call them. Load several at once when a question needs them.',
        parameters: {
            type: 'object',
            properties: {
                names: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Exact tool names from the TOOL CATALOGUE block.',
                },
            },
            required: ['names'],
            additionalProperties: false,
        },
    },
};

/** The catalogue line for one deferred tool: its exact name and a bounded
 *  description. The name is what `load_tools` takes; the line exists so the
 *  seat knows the tool is there at all. */
/** Routing hints — the discriminator a 110-char line cuts off. The
 *  near-synonym groups (the two stats tools, the three scanners, the two
 *  chart-studies readers, the two market compendiums, mark-vs-present)
 *  each get ONE clause appended VERBATIM after the truncation, so a model
 *  picking from the catalogue line alone cannot confuse the pair. A hint
 *  names the OTHER tool, never re-explains its own. */
export const ROUTING_HINTS: Record<string, string> = {
    get_setup_history_stats: 'Quick per-coin read incl. worst lesson; for the sample-conditioned rate with a CI use setup_base_rate.',
    setup_base_rate: 'Sample-conditioned rate with a Wilson CI (refuses thin samples); for the quick read use get_setup_history_stats.',
    scan_setups: 'Chart-pattern scan for ONE symbol; market-wide table is run_screener; structure playbooks are scan_playbooks.',
    run_screener: 'Market-wide table over all USDT perps; for one symbol use scan_setups.',
    scan_playbooks: 'Structure playbooks (rotation, failed IB, spring/UTAD, sweep+shift); chart patterns are scan_setups.',
    get_chart_studies: "Values on the chart's drawn lines; for a named study computed on demand use get_indicators.",
    get_indicators: 'Named studies computed on demand; for the chart drawn values use get_chart_studies.',
    get_market_packet: 'One-coin summaries + session/derivatives; per-timeframe candle rows are get_all_timeframes.',
    get_all_timeframes: 'Per-timeframe candle rows + formations; one-coin summaries are get_market_packet.',
    mark_trade_levels: 'Marks entry/stop/targets WITHOUT a card; presenting a trade for logging is present_trade.',
};

export const catalogueLine = (def: DeskToolDefinition): string => {
    const desc = def.function.description.replace(/\s+/g, ' ').trim();
    const bounded = desc.length > 110 ? `${desc.slice(0, 110).replace(/\s+\S*$/, '')}…` : desc;
    const hint = ROUTING_HINTS[def.function.name];
    return `- ${def.function.name}: ${bounded}${hint ? ` — ${hint}` : ''}`;
};

/** The deferred names a turn may load, gated by the seat's own allow-list.
 *  Silent legacy aliases stay executable but never bloat the catalogue. */
export const loadableDeskToolNamesFor = (
    nativeTools: boolean,
    allowedTools?: SeatToolGrant,
    planMode = false,
    extraNames: readonly string[] = [],
): string[] => {
    if (!nativeTools) return [];
    const staticNames = DESK_TOOL_DEFINITIONS
        .map(d => d.function.name)
        .filter(name => !INITIAL_DESK_TOOL_NAMES.includes(name)
            && !SILENT_LEGACY_TOOL_ALIASES.has(name)
            && seatAllows(allowedTools, name)
            && (!planMode || !isBlockedInPlanMode(name)));
    // Dynamic MCP names are granted by the trader's server config, not by the
    // static seat list; Plan Mode is already applied by the discovery filter.
    const extras = extraNames.filter(name => !staticNames.includes(name)
        && !INITIAL_DESK_TOOL_NAMES.includes(name)
        && (!planMode || !isBlockedInPlanMode(name))
        && (name.startsWith('mcp__')
            ? seatAllowsMcp(allowedTools)
            : seatAllows(allowedTools, name)));
    return [...staticNames, ...extras];
};

/** Build the catalogue for the deferred names THIS turn can load. Pure and
 *  exported: the loop and the contract check read the same function. */
export const buildDeskToolCatalogue = (
    names: readonly string[],
    extraDefs: readonly DeskToolDefinition[] = [],
): string => {
    const byName = new Map([
        ...CHART_ACTION_TOOL_DEFS.map(d => [d.function.name, d] as const),
        ...DESK_TOOL_DEFINITIONS.map(d => [d.function.name, d] as const),
        ...extraDefs.map(d => [d.function.name, d] as const),
    ]);
    return names
        .map(name => byName.get(name))
        .filter((def): def is DeskToolDefinition => Boolean(def))
        .map(catalogueLine)
        .join('\n');
};

/**
 * Chart-action tools — everything the user can do on the trade chart, the
 * model can do too. These reach the model ONLY when the caller wires an
 * executor (executePanelTool): the Chart AI panel owns the live canvas, so
 * it dispatches the calls into TradeView's drawing state. Floor debates
 * without a chart never see them.
 */

/**
 * The desk mandate, composed from the tools this turn can ACTUALLY call.
 *
 * `DESK_TOOLS_PROMPT` used to be one static string appended verbatim to every
 * tool-bearing turn, and it ordered the seat to read `get_chart_view` before
 * naming a shape and to name `draw_on_chart` to make a level visible. The Chat
 * surface's allow-list refuses both calls, so a seat there was told to do a
 * thing its own executor would refuse — which does not read to the model as
 * "this home has no chart", it reads as a duty, and the turn either burns a
 * round trying to fetch it or invents the shape. The offer-list filter already
 * gated the DEFINITIONS; this gates the PROSE, the half no executor refuses.
 *
 * Pass `undefined` for "everything is offered" (the dock, the analysis send).
 */

/** Anthropic Messages API tool schema (from OpenAI-style defs). */
export const toAnthropicTools = (tools: DeskToolDefinition[] = DESK_TOOL_DEFINITIONS): unknown[] =>
    tools.map(t => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters,
    }));

