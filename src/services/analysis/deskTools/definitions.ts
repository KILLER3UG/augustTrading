import { type SeatToolGrant, isBlockedInPlanMode } from '../../../utils/toolKinds';
import { CHART_ACTION_TOOL_DEFS } from './toolSchemas/chartToolSchemas';
import { seatAllows, seatAllowsMcp } from './seatGrant';
import { ACTION_TOOL_DEFINITIONS } from './toolSchemas/actionToolSchemas';
import { ANALYSIS_TOOL_DEFINITIONS } from './toolSchemas/analysisToolSchemas';
import { JOURNAL_TOOL_DEFINITIONS } from './toolSchemas/journalToolSchemas';
import { MARKET_TOOL_DEFINITIONS } from './toolSchemas/marketToolSchemas';
import { MEMORY_TOOL_DEFINITIONS } from './toolSchemas/memoryToolSchemas';
import { PROFILE_TOOL_DEFINITIONS } from './toolSchemas/profileToolSchemas';
import { SCAN_TOOL_DEFINITIONS } from './toolSchemas/scanToolSchemas';
import { WORKFLOW_TOOL_DEFINITIONS } from './toolSchemas/workflowToolSchemas';
import type { DeskToolDefinition } from './types';

/**
 * Which tools exist, and which ones a turn starts with. All definitions together are about 13,000 tokens and would be
 * sent again in every round, so a turn starts with a few. The others are listed by name in the "tool catalogue" of the
 * system prompt, and the model loads them with `load_tools`.
 */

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

/** Older tool names. They still work, but no model is told about them. */
export const SILENT_LEGACY_TOOL_ALIASES: ReadonlySet<string> = new Set([
    'remember',
    'read_memory',
    'forget',
    'recall',
    'recall_chat',
    'memory_search_sessions',
    'skill_write',
]);

/** The chart tools a turn starts with, when there is a chart. */
export const INITIAL_CHART_ACTION_NAMES: ReadonlySet<string> = new Set([
    'draw_on_chart',
    'draw_tool_levels',
    'mark_trade_levels',
    'present_trade',
    'decline_trade',
    'watch_price',
    'inspect_chart_image',
]);

/** The other tools a turn starts with. Each one costs tokens in every round; leaving one out costs a round when a turn
 *  needs it. */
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
 * For small local models, whose context window has room for fewer tools. The three reads that every setup needs
 * (`get_all_timeframes`, `get_derivatives`, `get_indicators`) take the place of tools that a setup rarely needs.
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

/** `present_trade` already draws the levels, so the other tools that draw levels can wait. */
export const COMPACT_LOCAL_INITIAL_CHART_ACTION_NAMES: ReadonlySet<string> = new Set([
    'draw_on_chart',
    'present_trade',
    'decline_trade',
    'watch_price',
    'inspect_chart_image',
]);

/** MCP tools that a small local model starts with, when a connected server has them. Without the server's name. */
export const COMPACT_LOCAL_TURN1_MCP_TOOL_SLUGS: readonly string[] = [
    'symbol_traps_and_news',
    'macro_news_brief',
];

/**
 * Tools of the quant engine, an MCP server that computes its own signals. They are only offered when the trader has
 * turned the engine on. A model may check its setup against a signal, but the signal never decides.
 */
export const QUANT_ENGINE_MCP_TOOL_SLUGS: readonly string[] = [
    'alpha_symbol_signal',
    'alpha_market_scan',
];

/** The tool part of `mcp__<server>__<tool>`, or null for any other name. */
const mcpToolSlug = (name: string): string | null => {
    const match = /^mcp__.+?__(.+)$/.exec(name);
    return match ? match[1] : null;
};

export const isQuantEngineMcpTool = (name: string): boolean => {
    const slug = mcpToolSlug(name);
    return slug !== null && QUANT_ENGINE_MCP_TOOL_SLUGS.includes(slug);
};

/** Filter the MCP tools with this right after they are found, so that everything after it sees the same list. */
export const withQuantEngineSetting = <T extends { function: { name: string } }>(
    defs: readonly T[],
    quantEngineEnabled: boolean,
): T[] => (quantEngineEnabled ? [...defs] : defs.filter(d => !isQuantEngineMcpTool(d.function.name)));

type TurnOneProfile = 'reasoning' | 'standard' | 'compact_local' | undefined;

export const initialDeskToolNamesFor = (profile: TurnOneProfile): readonly string[] =>
    profile === 'compact_local' ? COMPACT_LOCAL_INITIAL_DESK_TOOL_NAMES : INITIAL_DESK_TOOL_NAMES;

export const initialChartActionNamesFor = (profile: TurnOneProfile): ReadonlySet<string> =>
    profile === 'compact_local' ? COMPACT_LOCAL_INITIAL_CHART_ACTION_NAMES : INITIAL_CHART_ACTION_NAMES;

/** The connected MCP tools that a turn starts with. The quant engine is never among them, so that no model is pushed to it. */
export const turnOneMcpToolNamesFor = (profile: TurnOneProfile, mcpToolNames: readonly string[]): string[] => {
    const promoted: readonly string[] = profile === 'compact_local' ? COMPACT_LOCAL_TURN1_MCP_TOOL_SLUGS : [];
    return mcpToolNames.filter(name => {
        const slug = mcpToolSlug(name);
        return slug !== null && promoted.includes(slug);
    });
};

/** Added to the catalogue line of tools that are easy to mix up. Each hint names the other tool. */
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

const MAX_CATALOGUE_CHARS = 110;

const catalogueLine = (def: DeskToolDefinition): string => {
    const desc = def.function.description.replace(/\s+/g, ' ').trim();
    const bounded = desc.length > MAX_CATALOGUE_CHARS ? `${desc.slice(0, MAX_CATALOGUE_CHARS).replace(/\s+\S*$/, '')}…` : desc;
    const hint = ROUTING_HINTS[def.function.name];
    return `- ${def.function.name}: ${bounded}${hint ? ` — ${hint}` : ''}`;
};

/** The names that `load_tools` accepts in this turn. `extraNames` are custom and MCP tools, `initialNames` the tools that
 *  the turn already has. */
export const loadableDeskToolNamesFor = (
    nativeTools: boolean,
    allowedTools?: SeatToolGrant,
    planMode = false,
    extraNames: readonly string[] = [],
    initialNames: readonly string[] = INITIAL_DESK_TOOL_NAMES,
): string[] => {
    if (!nativeTools) return [];
    const staticNames = DESK_TOOL_DEFINITIONS
        .map(d => d.function.name)
        .filter(name => !initialNames.includes(name)
            && !SILENT_LEGACY_TOOL_ALIASES.has(name)
            && seatAllows(allowedTools, name)
            && (!planMode || !isBlockedInPlanMode(name)));
    const extras = extraNames.filter(name => !staticNames.includes(name)
        && !initialNames.includes(name)
        && (!planMode || !isBlockedInPlanMode(name))
        && (name.startsWith('mcp__')
            ? seatAllowsMcp(allowedTools)
            : seatAllows(allowedTools, name)));
    return [...staticNames, ...extras];
};

/** The text of the tool catalogue: one line for each tool that can be loaded. */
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

/** The definitions in the form that the Anthropic API expects. */
export const toAnthropicTools = (tools: DeskToolDefinition[] = DESK_TOOL_DEFINITIONS): unknown[] =>
    tools.map(t => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters,
    }));

