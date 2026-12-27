import { DeskToolDefinition } from './types';
import { seatAllows, seatAllowsMcp } from './seatGrant';
/**
 * Desk tools — live lookups analysts can call before writing the trade brief.
 * Uses existing market services + a keyless web search (DuckDuckGo).
 * Confirmed ToolForge tools (model-authored HTTP recipes, services/tools/
 * toolForge) merge into the same loop via their own hardened executor.
 */

import { isBlockedInPlanMode } from '../../../utils/toolKinds';
import { CHART_ACTION_TOOL_DEFS } from '.././deskToolShared';
// The moved vocabulary is re-exported for the lazy consumers and the
// contract suite: one definition, two addresses.
// The market-structure tools ride in LAZY: the cores
// and their adapter stay out of the entry graph until a seat actually calls
// one (O-146 — the entry chunk is over its ratchet; a static import here
// grows it for every boot). Types are erased, so they may import statically.

/** The one lazy door to the market-structure tool adapters. */
import { type SeatToolGrant } from '../../../utils/toolKinds';
import { MEMORY_TOOL_DEFINITIONS } from './toolSchemas/memoryToolSchemas';
import { WORKFLOW_TOOL_DEFINITIONS } from './toolSchemas/workflowToolSchemas';
import { MARKET_TOOL_DEFINITIONS } from './toolSchemas/marketToolSchemas';
import { ANALYSIS_TOOL_DEFINITIONS } from './toolSchemas/analysisToolSchemas';
import { JOURNAL_TOOL_DEFINITIONS } from './toolSchemas/journalToolSchemas';
import { SCAN_TOOL_DEFINITIONS } from './toolSchemas/scanToolSchemas';
import { ACTION_TOOL_DEFINITIONS } from './toolSchemas/actionToolSchemas';
import { PROFILE_TOOL_DEFINITIONS } from './toolSchemas/profileToolSchemas';

export const DESK_TOOL_DEFINITIONS: DeskToolDefinition[] = [
    ...MEMORY_TOOL_DEFINITIONS,
    ...WORKFLOW_TOOL_DEFINITIONS,
    ...MARKET_TOOL_DEFINITIONS,
    ...ANALYSIS_TOOL_DEFINITIONS,
    ...JOURNAL_TOOL_DEFINITIONS,
    ...SCAN_TOOL_DEFINITIONS,
    ...ACTION_TOOL_DEFINITIONS,
    ...PROFILE_TOOL_DEFINITIONS,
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

/**
 * compact_local Turn 1 — a SWAP, not a second, larger set.
 *
 * A small local model (≤32k window, Ollama / LM Studio / llama.cpp) pays for
 * every schema on every round, and it spends a whole round of its 8 on
 * `load_tools` before it can read a higher timeframe or the funding tape.
 * So this profile trades the tools a setup read rarely needs on Turn 1
 * (find_best_setups, skill_view, memory_add/memory_update, update_plan,
 * paper_account/paper_order, switch_chart_symbol) for the three reads every
 * setup needs (get_all_timeframes, get_derivatives, get_indicators). The
 * swapped-out tools stay one `load_tools` away. Names the compact kernel
 * routes to (`trade_math`, `session_search`, `memory`, `skill_manage`) stay.
 * The `reasoning` / `standard` profiles keep INITIAL_DESK_TOOL_NAMES.
 */
export const COMPACT_LOCAL_INITIAL_DESK_TOOL_NAMES: readonly string[] = [
    'get_market_packet',
    'get_all_timeframes',
    'get_derivatives',
    'get_indicators',
    'get_chart_view',
    'get_key_levels',
    'read_tool_output',
    'trade_math',
    'emit_signal',
    'ask_user_input',
    'memory',
    'session_search',
    'skill_manage',
];

/** compact_local chart actions on Turn 1: `present_trade` already draws the
 *  entry/stop/targets, so `mark_trade_levels` and `draw_tool_levels` defer. */
export const COMPACT_LOCAL_INITIAL_CHART_ACTION_NAMES: ReadonlySet<string> = new Set([
    'draw_on_chart',
    'present_trade',
    'decline_trade',
    'watch_price',
    'inspect_chart_image',
]);

/** MCP tool slugs a compact_local turn gets on Turn 1 WHEN a connected server
 *  offers them (the Agentic-Trading macro/news + trap gate). Matched on the
 *  tool slug, never the server slug, and never named in a static prompt —
 *  a disconnected server simply contributes nothing. */
export const COMPACT_LOCAL_TURN1_MCP_TOOL_SLUGS: readonly string[] = [
    'symbol_traps_and_news',
    'macro_news_brief',
];

/** MCP tool slugs of the K2-CSMF quant engine (Agentic-Trading MCP server).
 *  Offered ONLY while the trader's `quantEngineEnabled` setting is on; see
 *  `withQuantEngineSetting`. The engine is a verifier: a model may check its
 *  own setup against the signal, but the signal never gates the decision. */
export const QUANT_ENGINE_MCP_TOOL_SLUGS: readonly string[] = [
    'alpha_symbol_signal',
    'alpha_market_scan',
];

/** The tool slug of a discovered `mcp__<server>__<tool>` name, or null. */
const mcpToolSlug = (name: string): string | null => {
    const match = /^mcp__.+?__(.+)$/.exec(name);
    return match ? match[1] : null;
};

export const isQuantEngineMcpTool = (name: string): boolean => {
    const slug = mcpToolSlug(name);
    return slug !== null && QUANT_ENGINE_MCP_TOOL_SLUGS.includes(slug);
};

/** Apply the quant-engine setting to the discovered MCP definitions.
 *  Discovery runs once per turn and every later consumer (Turn-1 promotion,
 *  the catalogue, `load_tools`) reads the filtered list, so they cannot
 *  disagree. The executor re-checks the setting for a name typed anyway. */
export const withQuantEngineSetting = <T extends { function: { name: string } }>(
    defs: readonly T[],
    quantEngineEnabled: boolean,
): T[] => (quantEngineEnabled ? [...defs] : defs.filter(d => !isQuantEngineMcpTool(d.function.name)));

type TurnOneProfile = 'reasoning' | 'standard' | 'compact_local' | undefined;

/** The desk tools offered on Turn 1 for a prompt profile. */
export const initialDeskToolNamesFor = (profile: TurnOneProfile): readonly string[] =>
    profile === 'compact_local' ? COMPACT_LOCAL_INITIAL_DESK_TOOL_NAMES : INITIAL_DESK_TOOL_NAMES;

/** The chart actions offered on Turn 1 for a prompt profile. */
export const initialChartActionNamesFor = (profile: TurnOneProfile): ReadonlySet<string> =>
    profile === 'compact_local' ? COMPACT_LOCAL_INITIAL_CHART_ACTION_NAMES : INITIAL_CHART_ACTION_NAMES;

/** The discovered `mcp__<server>__<tool>` names promoted to Turn 1 for a
 *  profile. Only names a server actually offers can come back; quant-engine
 *  names are present only when the trader turned the engine on (they were
 *  filtered at discovery otherwise, see `withQuantEngineSetting`). */
export const turnOneMcpToolNamesFor = (profile: TurnOneProfile, mcpToolNames: readonly string[]): string[] => {
    // The trap/news pair on compact_local only. The quant engine is never
    // promoted: it is a verifier, one `load_tools` away when the trader
    // turned it on, and Turn 1 must not nudge every model toward it.
    const promoted: readonly string[] = profile === 'compact_local' ? COMPACT_LOCAL_TURN1_MCP_TOOL_SLUGS : [];
    return mcpToolNames.filter(name => {
        const slug = mcpToolSlug(name);
        return slug !== null && promoted.includes(slug);
    });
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
    standing_trigger: 'Also for "tell me when ANY coin has a setup": kind market_scan watches the whole market. One price level is watch_price.',
    mark_trade_levels: 'Marks entry/stop/targets WITHOUT a card; presenting a trade for logging is present_trade.',
};

const catalogueLine = (def: DeskToolDefinition): string => {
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
    /** The names already on Turn 1 (profile-specific desk set plus any
     *  promoted MCP names); they are never also offered as loadable. */
    initialNames: readonly string[] = INITIAL_DESK_TOOL_NAMES,
): string[] => {
    if (!nativeTools) return [];
    const staticNames = DESK_TOOL_DEFINITIONS
        .map(d => d.function.name)
        .filter(name => !initialNames.includes(name)
            && !SILENT_LEGACY_TOOL_ALIASES.has(name)
            && seatAllows(allowedTools, name)
            && (!planMode || !isBlockedInPlanMode(name)));
    // Dynamic MCP names are granted by the trader's server config, not by the
    // static seat list; Plan Mode is already applied by the discovery filter.
    const extras = extraNames.filter(name => !staticNames.includes(name)
        && !initialNames.includes(name)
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

