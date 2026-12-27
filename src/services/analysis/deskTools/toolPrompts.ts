import { getHarnessSettings } from '../../../utils/harnessSettings';

/** What prompts say about the desk tools. Loaded at startup, so it may not import a tool. */

/** What a model reads when it has no chart to look at, best first. */
const CANDLE_READS = ['get_all_timeframes', 'get_indicators'];

/**
 * The rules for using the tools. Only tools in `offered` are named, because a model tries to call every tool it reads about.
 * Without `offered`, all of them are. With `deferred`, the model has to load most tools before it can call them.
 */
export const deskToolsMandateFor = (offered?: readonly string[], deferred = false): string => {
    const has = (name: string): boolean => offered === undefined || offered.includes(name);
    /** The sentence, when all the tools it names are there. */
    const when = (tools: string | string[], sentence: string): string => [tools].flat().every(has) ? sentence : '';

    const candleRead = CANDLE_READS.find(has);
    const shapes = has('get_chart_view')
        ? 'BEFORE NAMING SHAPES: verify patterns, swings or structure breaks via `get_chart_view` (or `get_all_timeframes`).'
        : candleRead
            ? `BEFORE NAMING SHAPES: no chart canvas is attached here — derive swings/structure strictly from \`${candleRead}\` candles.`
            : 'BEFORE NAMING SHAPES: no chart read is offered; do not infer visual chart shapes.';
    const drawing = has('draw_on_chart') || has('mark_trade_levels')
        ? 'Plot exact levels via `draw_on_chart`/`mark_trade_levels`.'
        : 'No chart canvas is active here — state exact numeric levels in text without offering to draw.';
    const computed = [
        when('get_regime', '`get_regime` tags trend/range/vol (`regime_id`)'),
        when('trade_math', '`trade_math` = net R:R & break-even before `present_trade`'),
        when('meta_label', '`meta_label` = TAKE/REDUCE/SKIP history'),
        when('draw_tool_levels', '`draw_tool_levels` plots computed tool/divergence levels'),
        when('session_search', '`session_search` queries past transcripts'),
    ].filter(Boolean).join('; ');
    const mayChangeItself = getHarnessSettings().selfModificationMode !== 'off';

    return [
        '**DESK TOOLS (live tools before citing numbers; `symbol` for non-chart coins; prefer 0-2 calls):**',
        deferred
            ? 'ONLY CORE TOOLS LOADED ON TURN 1: call `load_tools` with exact names from TOOL CATALOGUE below whenever a task needs extended structure, backtest (`setup_replay`), or `divergences`.'
            : '',
        [
            shapes,
            drawing,
            when('get_key_levels', 'For KEY LEVELS, call `get_key_levels` and copy its `key-levels` fence verbatim.'),
            when('run_monte_carlo', '`run_monte_carlo` measures volatility from ATR14 unless overridden; report assumptions and timeouts.'),
            when('update_plan', 'PLANNING GATE: `update_plan` ONLY for multi-step >=3-phase work in Round 1; NEVER call it on a simple question.'),
        ].filter(Boolean).join(' '),
        mayChangeItself
            ? when('propose_self_change', 'Self-mod enabled: check `list_self_changes` before calling `propose_self_change`.')
            : '',
        when(
            ['find_best_setups', 'switch_chart_symbol'],
            'MARKET DISCOVERY: `find_best_setups` ranks live setups (`run_screener` raw table); `switch_chart_symbol` switches chart. Read `get_market_packet` before sizing a discovered symbol.',
        ),
        computed && `COMPUTED TOOLS: ${computed}.`,
        'Answer in prose/markdown from tool findings — no JSON dumps or schemas.',
    ].filter(Boolean).join('\n');
};

/** For a turn that can call every desk tool. */
export const DESK_TOOLS_PROMPT = deskToolsMandateFor();

/** Both the trade chat and the Chat page add it, since both offer the paper tools. */
export const PAPER_TRADING_PROMPT = [
    'PAPER TRADING (local simulation, no exchange keys):',
    'Call `paper_account` before sizing; `paper_order` takes open_market, open_limit (fills strictly past limit), modify_sl_tp, close, cancel, annotate. An entry needs `strategy` and `thesis`.',
    'Fills are deterministic (L2 depth, 0.02%/0.05% fees, mark-price liquidation); risk/leverage/drawdown walls enforced in code (report refusals plainly; simulated rows stay under Journal → Paper).',
].join('\n');

/** For models that can't call tools the normal way and have to write the call as text. */
export const TEXT_TOOL_FALLBACK_PROMPT = `
If native function calling is unavailable, request a tool by emitting exactly:
<tool_call name="TOOL_NAME">{"arg":"value"}</tool_call>
Then wait for TOOL RESULT blocks before the public reply. Never invent tool results.
`;
