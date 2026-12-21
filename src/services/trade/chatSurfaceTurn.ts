/**
 * chatSurfaceTurn — ONE Chat-surface turn against the desk-tool transport.
 *
 * The Agents surface answered with `streamQuickResponse`: one request, no tools.
 * So a question about the current price was answered out of the model's
 * training data while the Chart AI dock, asked the same question, looked it up.
 * Stage 20's premise is that a seat finds things out by CALLING, so both homes
 * now run the same executor (`services/trade/toolTurn`). What differs is the
 * ROW: the dock writes a `chatStore` `LiveEntry`, the Agents surface writes a
 * canonical `Message` — the record the rail, the Journal and the learning loop
 * read. The sink below is that difference and nothing else.
 *
 * Tools are the canvas-free half of the dock's set plus `present_trade`: market
 * lookups, indicator studies, the journal, past sessions, the notebook, skills,
 * search, the screener, and a plan the trader can log. The other seven
 * `CHART_ACTION_TOOL_DEFS` (draw / draw_detected / mark_trade_levels /
 * clear_chart_drawings / watch_price / wake_me / cancel_watch) are NOT offered
 * here, and that is not a shortcut: `streamChatWithDeskTools` lists a
 * chart-action definition only when the caller dispatches it AND the seat's own
 * allow-list names it, and this surface has no canvas to draw on and no chart to
 * arm a level-watch against. Offering a tool the executor would have to refuse
 * is the dead-affordance bug moved one layer down into the prompt.
 *
 * BOTS ARE NOT HERE. A bot-bound thread in this surface keeps
 * `streamQuickResponse` (stage 20 owner ruling): the roster answers with its
 * persona and its own memory, and `useBotMailbox` / `groupRounds`
 * are deliberately not moved onto the tool turn.
 */

import type { LoggedTrade } from '../../types';
import type { Message } from '../../types/message';
import type { ProviderConfig } from '../../types/provider';
import type { ChatMessage } from '../providers/GenericProviderService';
import { MessageRole } from '../../types';
import { CASUAL_CHAT_SYSTEM_PROMPT, CHAT_SURFACE_SYSTEM_PROMPT } from '../../constants/prompts/chatPrompts';
import {
    buildChatSurfaceSystemPrompt,
    formatRiskConstitutionBlock,
    resolveEffectivePromptProfile,
} from '../../constants/prompts/tradingKernel';
import type { EffectivePromptProfile } from '../../types/provider';
import { RISK_MANAGEMENT_RULES } from '../../constants/prompts/analysisPrompts';
import { getPrompt } from '../infrastructure/PromptOverrideService';
import { TASK_BUDGETS } from '../providers/taskBudgets';
import { resolveComposerEffort, type ReasoningEffort } from '../providers/reasoningControls';
import { buildSkillsIndexForPrompt, usableSkillRows } from './tradeChatContext';
import { promptSkillRows } from '../learning/skillManage';
import { getMemoryFiles } from '../learning/MemoryFilesService';
import { buildNotebookTopicsIndex } from '../learning/memoryTopics';
import { buildLearningRulesIndex } from '../../utils/learningRulesIndex';
import { dedupeInjectionBlocks } from '../../utils/memoryInjectionDedup';
import { storageService } from '../infrastructure/StorageService';
import { indexBudgetFor } from '../../utils/promptIndexBudget';
import { getHarnessSettings, RISK_CONSTITUTION_MAX_CHARS } from '../../utils/harnessSettings';
import { DEFAULT_CONTEXT_WINDOW_TOKENS, resolveContextWindow } from '../../utils/contextWindow';
import { activeStrategiesBlock } from '../learning/strategyStore';
import { buildProfileMemoryIndex, listProfileMemories } from '../learning/profileMemory';
import { buildCuratedMemoryPromptBlock, getCachedCuratedMemorySnapshot } from '../learning/curatedMemory';
import { selectFailureEpisodes, selectPreTurnMemories } from '../learning/memoryRecallCore';
import { listDeclines } from './declineLog';
import { readSignals } from '../signals/signalLedger';
import { autopsyRowsFromSignals, classifyUtcSession } from '../learning/executionAutopsyCore';
import { buildGoalsIndex, focusedGoal, goalMatchesMessage, listGoals } from '../goals/GoalService';
import { runToolTurn, type CaptureSnapshot, type ToolTurnEvents, type ToolTurnOutcome, type ToolTurnRequest } from './toolTurn';
import * as chatStore from './chatStore';
import { isMarketReadTool, PAPER_TRADING_PROMPT } from '../analysis/deskToolShared';
import { isBlockedInPlanMode, PLAN_MODE_MANDATE } from '../../utils/toolKinds';
import { collectLiveMarketContextForSymbol } from './scopedRulesRuntime';
import { evaluateScopedRules, formatLiveTapeHeader } from './scopedRules';
import { listSkillFiles, getSkill } from '../learning/SkillFileService';
import { cachedSkillStatusRows, touchSkillUsage } from '../learning/skillManage';
import { routeSkillsForContext } from '../learning/skillRoutingCore';
import { skillFormatIssues } from '../../utils/skillFrontmatter';
import { parseSlashSkillInvocation } from '../../utils/composerRefs';
import type { DeskToolCall, DeskToolResult } from '../analysis/DeskToolsService';
import { runPresentTrade } from './presentTradeTool';
import { drawingsControl } from './drawingsControl';
import { drawingFromChartTool, drawingsFromLevelTool } from './chartDrawings';
import { drawToolLevelsFromCall } from './drawToolLevels';
import { intervalSeconds } from '../../utils/chartIntervals';
import { userContentWithImage } from './userContentWithImage';
import { saveToolPayload } from './toolPayloadStore';
import { appendToolActions } from '../../utils/toolActions';
import { recordToolTurnUsage } from '../../utils/sessionUsage';
import { truncationNotice, withTruncationWindow } from '../../utils/finishReason';
import { plausibilityNotice } from './replyPlausibility';
import { liveMarkForSymbol, sameSymbol } from './symbolMark';
import { maybeRunAgentLearningPass, maybeRunMemoryDreamIfDue } from '../learning/learningPassWiring';
import { prepareStableSystemPrompt, surfacePrefixKey } from './systemPrefixCore';

// ─── Pass 5: market grounding on an ordinary Chat turn ──────────────────────
// A trader can ask for a live scan on a plain Chat line. Tools ARE offered on
// this surface (31 of them), but a model that ignores them and answers from
// memory looks identical to one that checked the tape. Deterministic code —
// not the model's discretion — decides when the FULL ANALYSIS mandate and the
// post-turn notice apply. These are pure helpers so both homes and the tests
// read the SAME decision; no regex over source files, and no loose regex over
// a prompt that would flag ordinary conversation.

/** Literal intents that mean "this is a reading of the live market, not a chat".
 *  Kept short and explicit: a greeting, an opinion or a notebook question must
 *  never be forced into a tool turn by a stray word. */
const MARKET_GROUNDING_PHRASES: readonly string[] = [
    'scan', 'screener', 'screen for', 'top setups', 'best setups', 'find setups', 'setups',
    'current price', 'live price', 'price now', 'price of', 'how much is',
    'rsi', 'ema', 'macd', 'indicator', 'indicators',
    'order book', 'derivatives', 'funding rate', 'open interest', 'liquidations',
    'key levels', 'market packet', 'market structure', 'check the tape', 'look up',
];

const escapeForMatcher = (phrase: string): string => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const MARKET_GROUNDING_MATCHERS: readonly RegExp[] = MARKET_GROUNDING_PHRASES.map(
    phrase => new RegExp(`(^|[^a-z0-9])${escapeForMatcher(phrase)}([^a-z0-9]|$)`),
);

/** True only when the trader's own line asks for a live-market reading. */
export const promptNeedsMarketGrounding = (prompt: string): boolean => {
    const text = (prompt ?? '').toLowerCase();
    return text.trim().length > 0 && MARKET_GROUNDING_MATCHERS.some(re => re.test(text));
};

/** One decision point for the turn's `requireTools`: an explicit Full analysis
 *  press OR a detected live-market intent. The button still wins on its own. */
export const shouldRequireTools = (prompt: string, fullAnalysis: boolean): boolean =>
    fullAnalysis === true || promptNeedsMarketGrounding(prompt);

/** The mandate text is kept verbatim so the injected instruction is the one
 *  the desk already knows how to answer. */
export const FULL_ANALYSIS_MANDATE =
    "\n\nFULL ANALYSIS REQUESTED: this turn is not a conversation, it is a reading. Call the market tools (price, book, derivatives, indicators, the trader's own log) before you state a number, and finish with present_trade if you have a plan. If you call nothing, say plainly that you did not look anything up.";

export const applyGroundingMandate = (systemText: string, requireTools: boolean): string =>
    requireTools ? `${systemText}${FULL_ANALYSIS_MANDATE}` : systemText;

/** Honest wording on an explicit Full analysis turn that called no tool —
 *  unchanged by the pass-5 strengthening. */
export const FULL_ANALYSIS_NOTHING_LOOKED_UP_NOTICE =
    'FULL ANALYSIS, NOTHING LOOKED UP: this turn called no market tool, so every number in it is the model’s own memory. Re-ask, or check the chart.';

/** Stronger wording for the case the harness actually proved: a plain Chat
 *  turn that ignored its tools and produced a scan-shaped fabrication. */
export const UNGROUNDED_CLAIM_NOTICE =
    'UNGROUNDED CLAIM: this turn called no market tool, yet it states live prices, setups or indicators. Those numbers are the model’s own memory, not the market. Re-ask with Full analysis, or check the chart.';

/** Honest warning when a model claims in prose that it marked/drew lines on
 *  the chart without actually calling any chart-drawing tool (common on free
 *  or weak-tool-calling models that hallucinate tool execution). */
export const UNGROUNDED_DRAW_CLAIM_NOTICE =
    'CHART NOT UPDATED: this model claimed to draw or mark levels on your chart without calling any drawing tool — zero lines were added. Re-ask explicitly or switch to a stronger tool-calling model.';

const UNGROUNDED_DRAW_CLAIM_MATCHER =
    /\b(?:\d+\s+lines?\s+(?:are|is)\s+(?:now\s+)?(?:live|marked|drawn|plotted|applied)\s+on\s+(?:your|the)\s+(?:\w+\s+)?chart|(?:i(?:'ve|\s+have)?|just)\s+(?:marked|drawn|plotted|re-?applied|placed|added)\s+(?:those|these|the|\d+)\s+(?:levels?|lines?|zones?|marks?)\s+on\s+(?:your|the)\s+(?:\w+\s+)?chart|re-?applied\s+(?:them|the\s+levels?|the\s+marks?)\s+(?:now|to\s+(?:your|the)\s+chart))\b/i;

export const looksLikeUngroundedDrawClaim = (answer: string): boolean =>
    UNGROUNDED_DRAW_CLAIM_MATCHER.test(answer ?? '');

export const chartDrawGroundingNotice = (args: {
    sawDrawTool: boolean;
    interrupted: boolean;
    answer: string;
}): string | null => {
    if (args.interrupted || args.sawDrawTool) return null;
    return looksLikeUngroundedDrawClaim(args.answer) ? UNGROUNDED_DRAW_CLAIM_NOTICE : null;
};

/** Does an answer READ like a live-market result? Conservative: it takes an
 *  explicit scan/completion phrase, a priced entry/stop/target/RSI with a
 *  number, or a quoted symbol with a price — not mere talk about the market. */
const UNGROUNDED_CLAIM_MATCHER =
    /\b(scan|screener|screen)\b[^.\n]{0,40}\b(complete|done|finished|results?)\b|\b(top|best)\s+setups?\b|\b(?:entry|stop[\s-]?loss|take[\s-]?profit|rsi)\b[^.\n]{0,24}\d|\b[a-z]{2,10}(?:usdt|usdc|busd|btc|eth)\b[^.\n]{0,60}\b\d[\d,]*(?:\.\d+)?\b/;

export const looksLikeUngroundedMarketClaim = (answer: string): boolean =>
    UNGROUNDED_CLAIM_MATCHER.test((answer ?? '').replace(/\[chart manifest[^\]]*\]/gi, '').toLowerCase());

export interface GroundingNoticeArgs {
    /** The trader pressed Full analysis (stage 20f), so keep the honest wording. */
    fullAnalysis: boolean;
    /** The mandate was injected (button OR detected live-market intent). */
    requireTools: boolean;
    /** A market-read tool actually ran this turn. */
    sawMarketTool: boolean;
    /** The trader stopped the turn — nothing to flag. */
    interrupted: boolean;
    /** Settled answer text, for fabricated-claim detection. */
    answer: string;
}

/** The post-turn honesty check, as a pure function of the settled turn.
 *  Null means no notice — greetings, opinions and tool-backed scans are left
 *  alone. A Full analysis turn keeps its existing wording; a grounding-detected
 *  ordinary turn is flagged only when the answer fabricates market data. */
export const groundingNotice = (args: GroundingNoticeArgs): string | null => {
    if (args.interrupted || args.sawMarketTool) return null;
    const fabricated = looksLikeUngroundedMarketClaim(args.answer);
    if (args.fullAnalysis) {
        return fabricated
            ? `${FULL_ANALYSIS_NOTHING_LOOKED_UP_NOTICE} UNGROUNDED CLAIM: those numbers were never looked up — treat them as invented.`
            : FULL_ANALYSIS_NOTHING_LOOKED_UP_NOTICE;
    }
    return fabricated ? UNGROUNDED_CLAIM_NOTICE : null;
};

/** The desk tools a Chat-surface seat may call. Everything here answers from
 *  the exchange, the journal, the notebook or the web — none of it needs the
 *  chart the trader is looking at, which is exactly what this surface lacks.
 *  Also enforced at execution (`executeDeskTool`'s allow-list), so a
 *  text-protocol seat that invents a `draw_on_chart` tag is refused, not
 *  silently answered by something that has no canvas to draw on. */
export const CHAT_SURFACE_TOOLS = [
    // Market tape — the reason this surface needed a tool turn at all.
    'get_price_snapshot', 'get_order_book', 'get_derivatives',
    'get_liquidations', 'get_session_context', 'get_market_packet', 'get_all_timeframes',
    'get_btc_context', 'get_indicators', 'project_future_price',
    // The P0 market-structure family (docs/plans/tools-upgrade.md): the desk
    // reads computed levels/flow/regime instead of estimating them.
    'get_key_levels', 'volume_profile', 'naked_pocs', 'vwap', 'order_flow',
    'effort_vs_result', 'auction_state', 'get_regime', 'trade_math',
    // The P1 family — read-only here: `draw_tool_levels` stays dock-only (no
    // canvas on this surface, and its receipt would have to promise one).
    'swing_structure', 'liquidity', 'imbalances', 'sr_zones', 'wyckoff_events',
    'setup_base_rate', 'playbook_attribution', 'risk_state',
    // The P2 composites: derivatives positioning + cross-market, plus the
    // family-H playbook scan and the advisory meta-label read.
    'derivatives_state', 'btc_relative', 'scan_playbooks', 'setup_replay', 'divergences', 'spot_vs_perp', 'scout_market', 'meta_label',
    // The trader's own history, as rows and as past sessions.
    'get_trade_log', 'recall', 'get_setup_history_stats', 'recall_chat',
    // Market-wide discovery and simulation.
    'web_search', 'scan_setups', 'run_screener', 'run_monte_carlo',
    // The ranked shortlist and the chart switch are session-wide, not
    // canvas-bound: a Chat-surface seat can find the best setups and put
    // one on the trader's chart without owning a live plot. Both are
    // registered in DESK_TOOL_NAMES, so the executor accepts them here.
    'find_best_setups', 'switch_chart_symbol',
    // The seat edits its own memory, skills and tools from here — the same
    // growth set the dock has, since neither half of it needs a canvas.
    // `skill_view` belongs here too: the skills index and the base prompt both
    // tell the seat to open a matched skill's full body BEFORE acting, and
    // this surface's tool list never carried it — the one call its own
    // instructions demanded was the one call the executor refused (the dead
    // affordance this file exists to prevent).
    'skill_view', 'skill_index', 'skill_write', 'write_memory_note', 'get_notebook_map', 'propose_strategy',
    'amend_memory', 'forge_tool',
    'remember', 'read_memory', 'forget',
    // The memory_* family (owner ruling 2026-11-10) — the names the always-on
    // fact index actually tells the seat to call. The aliases above still work.
    'memory_read', 'memory_add', 'memory_update', 'memory_delete', 'memory_search_sessions',
    // Pass-1 agent-driven memory — the bounded curated files, episodic recall
    // and the skill lifecycle are granted here for the same reason as the
    // memory_* family above: the system prompt names them, so the seat must
    // hold their schemas. check-contracts pins both grant lists.
    'memory', 'session_search', 'skill_manage',
    // The turn-scoped multi-step checklist: same seat as the growth tools,
    // no canvas and no persistence, so both homes can offer it.
    'update_plan',
    // The one tool with a human in it: it suspends the turn until the trader
    // answers (services/analysis/askUserInput.ts).
    'ask_user_input',
    // The agent's proposed settlement fix (audit P-6): it records a proposal the
    // transcript renders as a confirm card. The row is written only when the
    // trader confirms, through the journal's own correction path.
    'correct_trade_outcome',
    // The two AUTHORITY changes over an armed plan, and the read-only review.
    'update_trade', 'close_trade', 'run_review',
    // A risk-limit / guard-preset change is proposed, never applied: the card
    // is the only writer, through the settings path the trader owns.
    'propose_risk_change',
    'propose_strategy_activation',
    'refresh_journal_review',
    // The session plan and the promoted rule are proposals too: the cards are
    // the only writers, and both gates run in the service before a card exists.
    'propose_session_plan', 'propose_rule_change',
    // An AI-behavior setting is proposed, never applied: the confirmation
    // card is the only writer, through the settings path the trader owns.
    'propose_ai_setting_change',
    // Goal environments — durable work state the agent can shape mid-task.
    'list_goals', 'open_goal', 'create_goal', 'update_goal', 'restore_goal',
    // The harness's own change ledger. Reading it is always available; the two
    // writes are refused by the service unless the trader enabled
    // self-modification, and by UNATTENDED_DENY for any detached run.
    'list_self_changes', 'propose_self_change', 'revert_self_change',
    // The verdict IS a tool call in the post-debate app (stage 20's premise), so
    // the desk must be able to present a plan wherever the trader asks. The
    // shared executor draws nothing and arms no watch for this sink — and says
    // so in the receipt rather than promising a [HARNESS SIGNAL] that cannot come.
    'present_trade',
    // A skip is a decision; the Agents surface must be able to leave the HOLD
    // record it was told to consider.
    'decline_trade',
    // The signal ledger is the desk's own call record; the Agents home grades
    // its reads the same way the chart dock does.
    'emit_signal',
    // Anything that can be clipped must be able to be re-read.
    'read_tool_output',
    // Multi-timeframe confluence — catalogue-loadable on the desk (never a
    // turn-1 schema), and a plain compute here: no canvas needed.
    'scan_confluence',
    // Store-backed chart drawing: the Agents surface has no live canvas, but
    // the model's shapes persist into the SAME per-session/per-coin store the
    // dock renders — so a plan drawn here is on the chart the moment the
    // trader flips back. `draw_tool_levels` re-runs the named market tool and
    // stores its computed levels; nothing is restated by the model.
    'draw_on_chart', 'mark_trade_levels', 'draw_tool_levels', 'clear_chart_drawings',
    // Pass 3: the local simulated broker. Read the account before sizing;
    // the order tool cannot touch equity, caps or closed trades.
    'paper_account', 'paper_order',
];

/** Where a Chat-surface drawing lands: the turn's session + the ACTIVE
 *  composer symbol/interval. The bucket is the SAME one the dock's chart
 *  renders, so a shape drawn here appears on the canvas without a refresh. */
export interface ChatChartToolContext {
    sessionId?: string;
    symbol?: string | null;
    interval?: string;
}

/**
 * The Chat surface's STORE-BACKED chart-drawing executor — `draw_on_chart`,
 * `mark_trade_levels`, `draw_tool_levels`, `clear_chart_drawings`.
 *
 * This surface has no live canvas, so the executor writes straight into
 * `drawingsControl('model', sessionId, activeSymbol)` — the persisted
 * per-session/per-coin bucket the dock's chart loads on mount AND re-reads on
 * the `august:agent-drawings-changed` event. A plan drawn here is therefore on
 * the trader's chart the moment they switch back, without a refresh. The live
 * mark is fetched best-effort for the staleness stamp; a miss is handled by
 * the converters ("live mark unavailable"), never by percentage math on zero.
 */
export const executeChatSurfaceChartTool = async (
    call: DeskToolCall,
    ctx: ChatChartToolContext,
): Promise<DeskToolResult> => {
    const sid = (ctx.sessionId ?? '').trim() || 'chat-surface';
    const symbol = String(ctx.symbol ?? 'BTCUSDT').trim().toUpperCase() || 'BTCUSDT';
    const interval = ctx.interval ?? '15m';
    const args = call.arguments ?? {};
    const receipt = (ok: boolean, content: string): DeskToolResult =>
        ({ toolCallId: call.id, name: call.name, ok, content });
    const bucket = drawingsControl('model', sid, symbol);
    const repaint = (): void => {
        // The dock's TradeView listens for this and re-reads the bucket, so a
        // shape drawn here reaches the canvas without a reload.
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('august:agent-drawings-changed'));
    };
    if (call.name === 'clear_chart_drawings') {
        const scope = args.scope === 'all' ? 'all' : 'model';
        bucket.clear();
        if (scope === 'all') drawingsControl('user', sid, symbol).clear();
        repaint();
        return receipt(true, scope === 'all'
            ? `Cleared ALL stored drawings for ${symbol} in this session (the model's marks and the user's own shapes).`
            : `Cleared the model's own stored drawings for ${symbol} in this session (the user's shapes were kept).`);
    }
    const existing = bucket.list();
    // Live mark when the feed can answer — a miss is honest, never arithmetic
    // on zero (the converters emit "live mark unavailable").
    let drawnPrice: number | null = null;
    try {
        const { fetchMarkIndex } = await import('../analysis/MarketDataService');
        // Time-boxed: a slow/offline feed must never stall a drawing turn.
        const mark = await Promise.race([
            fetchMarkIndex(symbol),
            new Promise<null>(resolve => { setTimeout(() => resolve(null), 1_500); }),
        ]);
        const p = Number((mark as unknown as { markPrice?: unknown } | null)?.markPrice);
        if (Number.isFinite(p) && p > 0) drawnPrice = p;
    } catch { /* offline: the receipt says the mark is unavailable */ }
    const lastBarTime = Math.floor(Date.now() / 1000);
    if (call.name === 'mark_trade_levels') {
        const { drawings, error } = drawingsFromLevelTool(args, { drawnPrice, symbol, interval, existing });
        if (error) return receipt(false, `mark_trade_levels rejected: ${error}`);
        bucket.add(drawings);
        repaint();
        const listed = drawings.map(d => `${d.shortId ? `${d.shortId} ` : ''}${d.label} ${d.points[0].p}`).join(', ');
        return receipt(true, `Marked on the stored chart for ${symbol} (${interval}): ${listed}. The lines are on the chart as soon as you open it.`);
    }
    if (call.name === 'draw_tool_levels') {
        const { drawings, error, tool } = await drawToolLevelsFromCall(args, { symbol, interval, existing, lastBarTime, drawnPrice });
        if (error) return receipt(false, `draw_tool_levels rejected: ${error}`);
        bucket.add(drawings);
        repaint();
        const listed = drawings.map(d => `${d.shortId ? `${d.shortId} ` : ''}${d.label}${d.kind === 'rect' ? ' (zone)' : ''} @ ${d.points[0].p}`).join(', ');
        return receipt(true, `Drew ${tool}'s computed levels at the tool's own prices on the stored chart for ${symbol}: ${listed}.`);
    }
    // draw_on_chart — bars-ago anchors resolve against "now" (this surface has
    // no candle buffer; the newest candle is the live one).
    const { drawings, error, note } = drawingFromChartTool(args, {
        lastBarTime,
        barSeconds: intervalSeconds(interval as never),
        drawnPrice,
        symbol,
        interval,
        existing,
    });
    if (error) return receipt(false, `draw_on_chart rejected: ${error}`);
    bucket.add(drawings);
    repaint();
    const described = drawings
        .map(d => `${d.kind}${d.label ? ` "${d.label}"` : ''} @ ${d.points.map(p => p.p).join('→')}`)
        .join('; ');
    return receipt(true, `Drew on the stored chart for ${symbol} (${interval}): ${described}.${note ?? ''}`);
};

/** What travelled in one turn's system prompt: the text, and the skill slugs it
 *  was built from. The slugs come back WITH the text on purpose — a caller that
 *  records "which skills did this turn see" must not be able to disagree with the
 *  prompt it just sent, which is what two separate reads of the library invite. */
export interface ChatSurfacePrompt {
    text: string;
    skills: string[];
}

/** The window the index prints, and the list recorded, are the same window: a
 *  slug truncated out of the prompt is not a skill this turn had. */

const chatSurfaceStaticCache = new Map<string, { staticText: string; skills: string[] }>();

export const clearChatSurfacePromptCache = (sessionKey?: string): void => {
    if (sessionKey) {
        for (const key of chatSurfaceStaticCache.keys()) {
            if (key.startsWith(`${sessionKey}::`)) chatSurfaceStaticCache.delete(key);
        }
        return;
    }
    chatSurfaceStaticCache.clear();
};

/**
 * Assemble a surface mandate with the trader's notebook under it. When
 * `sessionKey` is supplied, the static prefix is frozen per session for KV-cache
 * stability while per-turn `goalTriggerHint` rides strictly at the tail.
 */
export const surfacePromptWith = (mandate: string, where: string, opts: { sessionKey?: string; memoryEnabled?: boolean; strategiesEnabled?: boolean; windowTokens?: number; matchText?: string; dynamicTailBlocks?: string[]; record?: { runId?: string; coin?: string } } = {}): ChatSurfacePrompt => {
    const memoryEnabled = opts.memoryEnabled !== false;
    // The trader's Risk Constitution rides the Agents-surface prefix too —
    // same source, same cap, same immutability contract as the dock.
    let constitutionBlock = '';
    let constitutionRaw = '';
    try {
        constitutionRaw = (getHarnessSettings().riskConstitution ?? '').slice(0, RISK_CONSTITUTION_MAX_CHARS);
        constitutionBlock = formatRiskConstitutionBlock(constitutionRaw);
    } catch { /* absent settings = no block */ }
    const windowTokens = opts.windowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
    let goalTriggerHint = '';
    if (opts.matchText) {
        try {
            const hit = listGoals()
                .filter(g => !g.focused && g.status === 'active' && goalMatchesMessage(g, opts.matchText as string))
                .slice(0, 2);
            if (hit.length > 0) {
                goalTriggerHint = `A goal's trigger matches this message: ${hit.map(g => `"${g.title}" (${g.slug})`).join(', ')} — read it with open_goal, and make it the environment only if the trader asks.`;
            }
        } catch {
            /* an unreadable goal store costs the hint, never the answer */
        }
    }
    const dynamicTail = (opts.dynamicTailBlocks ?? []).map(b => b.trim()).filter(Boolean);
    const cacheKey = opts.sessionKey
        ? `${opts.sessionKey}::${memoryEnabled ? 1 : 0}::${opts.strategiesEnabled !== false ? 1 : 0}::${windowTokens}::${mandate.length}::${where}::${constitutionRaw}`
        : null;
    const cachedStatic = cacheKey ? chatSurfaceStaticCache.get(cacheKey) : undefined;
    if (cachedStatic) {
        return {
            text: [cachedStatic.staticText, goalTriggerHint, ...dynamicTail].filter(Boolean).join('\n\n'),
            skills: cachedStatic.skills,
        };
    }
    const budget = indexBudgetFor(windowTokens);
    let riskMathBlock: string;
    try {
        riskMathBlock = getPrompt('analysis.risk_rules', RISK_MANAGEMENT_RULES).trim();
    } catch {
        riskMathBlock = RISK_MANAGEMENT_RULES.trim();
    }
    let skillsBlock: string;
    let skills: string[];
    try {
        const rows = promptSkillRows();
        skills = usableSkillRows(rows).slice(0, budget.skills).map(r => r.slug);
        skillsBlock = buildSkillsIndexForPrompt(rows, budget.skills, where);
    } catch {
        skills = [];
        skillsBlock = '';
    }
    let topicsBlock: string;
    try {
        const store = getMemoryFiles();
        topicsBlock = memoryEnabled ? buildNotebookTopicsIndex(store.files, store.folders, budget.topics) : '';
    } catch {
        topicsBlock = '';
    }
    let strategiesBlock: string;
    try {
        strategiesBlock = activeStrategiesBlock(3, { enabled: opts.strategiesEnabled });
    } catch {
        strategiesBlock = '';
    }
    let rulesBlock: string;
    try {
        if (memoryEnabled) {
            rulesBlock = buildLearningRulesIndex(storageService.loadLearningRules().rules, Math.min(6, budget.skills));
        } else {
            rulesBlock = '';
        }
    } catch {
        rulesBlock = '';
    }
    let memoryBlock: string;
    try {
        memoryBlock = memoryEnabled ? buildProfileMemoryIndex(undefined, budget.memory) : '';
    } catch {
        memoryBlock = '';
    }
    const curatedMemoryBlock = memoryEnabled
        ? buildCuratedMemoryPromptBlock(getCachedCuratedMemorySnapshot())
        : '';
    let goalsBlock: string;
    try {
        goalsBlock = buildGoalsIndex(budget.goals);
    } catch {
        goalsBlock = '';
    }
    const [skillsRulesSkills, skillsRulesRules] = skillsBlock && rulesBlock
        ? dedupeInjectionBlocks([skillsBlock, rulesBlock]).blocks
        : [skillsBlock, rulesBlock];
    const staticText = [mandate, riskMathBlock, goalsBlock, constitutionBlock, skillsRulesSkills, skillsRulesRules, topicsBlock, strategiesBlock, memoryBlock, curatedMemoryBlock, PAPER_TRADING_PROMPT].filter(Boolean).join('\n\n');
    if (cacheKey) {
        chatSurfaceStaticCache.set(cacheKey, { staticText, skills });
    }
    return {
        // Static prefix first, dynamic per-turn hint LAST. The leading order
        // [mandate, riskMathBlock, goalsBlock, …] is contract-pinned.
        text: [mandate, riskMathBlock, goalsBlock, constitutionBlock, skillsRulesSkills, skillsRulesRules, topicsBlock, strategiesBlock, memoryBlock, curatedMemoryBlock, PAPER_TRADING_PROMPT, goalTriggerHint, ...dynamicTail].filter(Boolean).join('\n\n'),
        skills,
    };
};

/**
 * The Agents surface's own system prompt (stage 20s), assembled the way the dock
 * assembles its seat prompt, with one difference this surface has to honour: the
 * skills heading says "what the trader asks about", because there is no chart
 * here to match against, and the mandate forbids the tool calls the canvas owns.
 */
export const chatSurfaceSystemPrompt = (opts: { sessionKey?: string; memoryEnabled?: boolean; strategiesEnabled?: boolean; windowTokens?: number; matchText?: string; dynamicTailBlocks?: string[]; promptProfile?: EffectivePromptProfile; record?: { runId?: string; coin?: string } } = {}): ChatSurfacePrompt =>
    surfacePromptWith(
        opts.promptProfile ? buildChatSurfaceSystemPrompt(opts.promptProfile) : CHAT_SURFACE_SYSTEM_PROMPT,
        'what the trader asks about',
        opts,
    );

/** The speaker key for this surface's live tool feed — `chatRowFrom` flattens
 *  `liveToolEvents` for the Chat row and `liveEntryFromMessage` does the same
 *  for the dock's projection of this row, so one key serves both homes. */
const DESK_SPEAKER = 'desk';

/** Rolling cap on the live tool feed, matching the ensemble feed's window so a
 *  long tool round does not turn a bubble into a log. Exported because the
 *  schedule sink (deleted 2026-10-24) wrote the SAME field on its row, and a
 *  second number there would mean one renderer trimming two ways. */
export const MAX_LIVE_TOOL_LINES = 8;

/** The retrieved-context block's character ceiling — the ONE budget for
 *  `extraContext`, enforced where the block is built.
 *
 *  The caller orders its parts by decision relevance (coin+direction lessons
 *  first, the broad notebook slice and the provider-accuracy table last), so
 *  this cap only ever clips that broad tail — never the lessons that decide
 *  THIS read.
 *
 *  12,000 chars ≈ 3,000 tokens at the app's conservative 4-chars-per-token
 *  estimate: ~1.5% of a 200k window, ~9% of a 32k one, and only on turns that
 *  actually retrieved context (a casual line with an empty journal pays
 *  nothing). The old 6,000 sat BELOW the notebook slice's own allowance
 *  (900 tokens ≈ 3,600 chars) plus the profile index and bot memory, so a
 *  well-used journal had the bundle cut mid-lesson on every send — the
 *  decision-relevant material was the first thing lost. Raised once, on
 *  purpose: the value is the trader's own closed-trade lessons reaching the
 *  model; the cost is a few dollars per thousand context-bearing turns at
 *  $1–5 per million input tokens. */
const EXTRA_CONTEXT_CHAR_CAP = 12_000;

/**
 * The prompt for a Chat-surface turn, built the way `streamQuickResponse`
 * built it — system, then history, then the live line — with one deliberate
 * difference: the screenshot attached to THIS line goes on the wire as a real
 * image part (a text-only seat is told it is there instead of answering blind).
 * Older history rows still travel as text; the dock re-sends its last ten, this
 * surface passes its whole conversation, and bolting images onto all of that
 * would be a cost decision rather than a correctness one.
 *
 * The trailing-prompt guard is load-bearing: the pipeline appends the trader's
 * own row to `messages` BEFORE the run, so `history` already ends with it.
 * Pushing it again would send the question twice — and skipping the push
 * without attaching the image there dropped the screenshot in the ordinary
 * case, because only the push branch built an image part.
 */
export const chatSurfaceTurnMessages = (
    history: readonly Message[],
    prompt: string,
    image: string | undefined,
    selectedModel: string,
    systemPrompt?: string,
    /** The 80%-trigger digest for turns this request no longer carries. Rides
     *  as a SECOND system message, after the standing instructions, so it can
     *  never displace them. Empty/absent changes nothing. */
    threadSummary?: string,
): ChatMessage[] => {
    const messages: ChatMessage[] = (history || []).map(m => ({
        role: m.role === MessageRole.AI ? 'assistant' : m.role === MessageRole.SYSTEM ? 'system' : 'user',
        content: m.text,
    }));
    messages.unshift({ role: 'system', content: systemPrompt || CASUAL_CHAT_SYSTEM_PROMPT });
    const digest = (threadSummary ?? '').trim();
    if (digest) {
        messages.splice(1, 0, {
            role: 'system',
            content: `EARLIER IN THIS SESSION (summarized as the context window filled; the most recent turns follow verbatim):\n${digest}`,
        });
    }
    const attachment = image ? { kind: 'image' as const, payload: image } : undefined;
    const last = messages[messages.length - 1];
    if (last?.content !== prompt) {
        messages.push({ role: 'user', content: userContentWithImage(prompt, attachment, selectedModel) });
    } else {
        // The row is already on the wire; the attachment is this turn's.
        last.content = userContentWithImage(prompt, attachment, selectedModel);
    }
    return messages;
};

export interface ChatSurfaceTurnRequest {
    config: ProviderConfig;
    history: readonly Message[];
    prompt: string;
    /** A chart screenshot attached to THIS line, as a dataURL. */
    image?: string;
    /** A bot persona overrides the casual prompt — bots stay chat-only, so
     *  this is for the surfaces that route here with their own mandate. */
    systemPrompt?: string;
    /** The composer's dial, forwarded exactly as `streamQuickResponse`
     *  forwarded it: unset means the task default, not a new tier. */
    effort?: ReasoningEffort;
    /** The Settings memory toggle. Default true; false strips the profile
     *  and topics blocks from the seat prompt (the write tools stay — the
     *  toggle is about what the seat READS, and the UI hides writes). */
    memoryEnabled?: boolean;
    /** The Settings → Strategies master switch. Default true; false strips the
     *  ACTIVE STRATEGIES and UPLOADED STRATEGY BOOKS blocks from the seat. It
     *  was previously read by nothing — the label beside the switch said the
     *  books were used while no seat had ever seen one. */
    strategiesEnabled?: boolean;
    /** See the note beside `contextBlock` in the executor. */
    extraContext?: string;
    /** Attribution stamp (Enhancement 5): the task-context slice recipe the
     *  caller composed for THIS turn. Rides the desk transport so an
     *  emit_signal records which LOAD recipe accompanied the call. */
    memoryRecipe?: import('../../types/signal').SignalMemoryRecipe;
    symbol?: string | null;
    interval?: string;
    /** The silent 80% digest for turns this request has outgrown. Written by
     *  the background summarizer and stored on the conversation; never awaited
     *  here. */
    threadSummary?: string;
    trades: LoggedTrade[];
    signal: AbortSignal;
    /** When the bubble was painted — every settle path reports from here. */
    startedAt: number;
    /** Patch THIS row. The caller binds the conversation and the message id, so
     *  a run that outlives the surface it started in still writes its own row. */
    patch: (fn: (m: Message) => Message) => void;
    /** Live paint, RAF-coalesced by the caller: absolute text + reasoning so
     *  far. Writing `thoughtProcesses` here too would fight the throttled
     *  casual updater that already owns that field. */
    paint: (text: string, thinking: string) => void;
    /** When true this turn is a FULL ANALYSIS, an instruction the trader gave on
     *  purpose (stage 20f) — so the seat is told to look things up, and the turn
     *  that ends without calling anything says so on the row. Explicit, because
     *  "no tool ran" is also what a text-only model does on an ordinary chat
     *  line, and a casual turn must not be shamed for answering a question. */
    requireTools?: boolean;
    /** True ONLY when the trader explicitly pressed Full analysis. Kept apart
     *  from `requireTools`, which is now also set for a detected live-market
     *  intent, so the post-turn notice keeps its honest wording on that path. */
    fullAnalysis?: boolean;
    /** Provenance id for the post-turn learning pass. The Chat surface's
     *  conversation id; falls back to a stable label when a caller has none. */
    sessionId?: string;
    /** Explicit Plan Mode override; defaults to active session's `chatStore.getPlanMode()`. */
    planMode?: boolean;
}

/** Run the turn. Transport errors propagate to the caller's catch: only it
 *  knows whether a failed turn is a toast, a row note, or both. */
export const runChatSurfaceTurn = async (req: ChatSurfaceTurnRequest): Promise<ToolTurnOutcome> => {
    let reasoning = '';
    let visible = '';
    // Measured from THIS turn's own event stream, not re-derived from the
    // settled row: the post-turn learning pass needs the same counts the dock
    // passes from `lastAi.tools`, and both homes must score alike.
    const toolNames: string[] = [];
    const toolLines: string[] = [];
    const events: ToolTurnEvents = {
        setText: text => { visible = text; req.paint(text, reasoning); },
        addReasoning: chunk => { reasoning += chunk; req.paint(visible, reasoning); },
        addToolCall: name => { toolNames.push(name); },
        // Append order, oldest first — the same order the dock's `tools` array
        // uses, because `liveEntryFromMessage` feeds these lines into it and
        // one renderer (ChatWorkTimeline) reads both homes.
        //
        // TWO fields, two jobs. `toolEvents` is the TRAIL: one line per entry,
        // uncapped, and the thing the settled work card draws — it is what
        // makes the rows a trader opens the rows the desk ran. `liveToolEvents`
        // is the LIVE feed: newline-joined and capped, because a bubble that
        // is still filling must not become a log.
        addToolLine: line => {
            toolLines.push(line);
            return req.patch(m => {
                const feed = m.liveToolEvents?.[DESK_SPEAKER] ?? '';
            const lines = feed ? `${feed}\n${line}`.split('\n') : [line];
            return {
                ...m,
                toolEvents: [...(m.toolEvents ?? []), line],
                liveToolEvents: { ...m.liveToolEvents, [DESK_SPEAKER]: lines.slice(-MAX_LIVE_TOOL_LINES).join('\n') },
            };
        }); },
        addLiveToolLine: line => req.patch(m => {
            const feed = m.liveToolEvents?.[DESK_SPEAKER] ?? '';
            const lines = feed ? `${feed}\n${line}`.split('\n') : [line];
            return { ...m, liveToolEvents: { ...m.liveToolEvents, [DESK_SPEAKER]: lines.slice(-MAX_LIVE_TOOL_LINES).join('\n') } };
        }),
        attachPayload: payload => {
            try {
                saveToolPayload(payload);
            } catch {
                // A payload write must never take down the transcript write it
                // is riding inside — the line already landed above.
            }
            // The id is what the expander opens onto, and it belongs to the
            // RESULT line — the desk loop emits the digest line first, so the
            // last line is the one the bytes are for. Without this the Chat
            // surface's tool rows could never expand: the payload was saved
            // and nothing could find it again.
            req.patch(m => {
                const ids = [...(m.toolIds ?? [])];
                const lines = m.toolEvents ?? [];
                // Keep the two arrays the same length: a payload that arrives
                // with no matching line pads with '' rather than shifting every
                // later id onto the wrong row.
                while (ids.length < lines.length) ids.push('');
                ids[Math.max(0, lines.length - 1)] = payload.toolCallId;
                return { ...m, toolIds: ids };
            });
        },
        // Side-effects (skill drafts, memory notes, forged tools) append through
        // the ONE ledger helper so this writer caps and copies exactly like the
        // pipeline's own; the row then shows them as status rows in both homes.
        addAction: action => req.patch(m => appendToolActions([m], m.id, [{ ...action, speaker: action.speaker || DESK_SPEAKER }])[0]),
    };

    // The training recorder's plan tee: filled by the structured present_trade
    // sink (in the transport below), read by runToolTurn at turn end.
    const planMode = req.planMode ?? (chatStore.getPlanMode(req.sessionId) || chatStore.getPlanMode());
    const planCapture: { planId: string | null; symbol: string | null; playbookId: string | null; snapshot: CaptureSnapshot | null } = { planId: null, symbol: null, playbookId: null, snapshot: null };
    const transport: ToolTurnRequest['transport'] = {
        defaultSymbol: req.symbol ?? null,
        // The dock's session id is the key the UpdatePlanPill subscribes with.
        sessionId: req.sessionId ?? undefined,
        // Enhancement 5: rides the transport to the desk executor, where an
        // emit_signal stamps it onto the ledger row (the attribution half).
        memoryRecipe: req.memoryRecipe,
        allowedTools: CHAT_SURFACE_TOOLS,
        goalAllowedTools: focusedGoal()?.policy.allowedTools,
        maxTokens: TASK_BUDGETS.chat,
        temperature: 0.4,
        reasoningEffort: resolveComposerEffort(req.effort, 'tradingDecision'),
        chartInterval: req.interval,
        trades: req.trades,
        planMode,
        // The desk CAN present a plan here, and this is the only chart-action
        // tool it may do: anything else returns null and falls through to the
        // core executor, whose allow-list refuses it. The sink writes the
        // canonical row and owns NEITHER a canvas NOR the level-watch, so the
        // receipt the model reads says exactly that instead of promising a
        // [HARNESS SIGNAL] that would never arrive.
        executePanelTool: async (call: Parameters<NonNullable<ToolTurnRequest['transport']['executePanelTool']>>[0]) => {
            if (planMode && isBlockedInPlanMode(call.name)) {
                return {
                    toolCallId: call.id,
                    name: call.name,
                    ok: false,
                    content: JSON.stringify({
                        ok: false,
                        error: 'plan_mode_locked',
                        tool: call.name,
                        reason: `${call.name} is locked on a /plan turn (read-only). Send the request without /plan to execute or write.`,
                    }),
                };
            }
            // Store-backed chart drawing: no canvas here — the shapes persist
            // into the session/coin bucket the dock's chart renders, so they
            // are on the chart the moment the trader switches back.
            if (call.name === 'draw_on_chart' || call.name === 'mark_trade_levels'
                || call.name === 'draw_tool_levels' || call.name === 'clear_chart_drawings') {
                // The bucket key is the DOCK's active session — the id the
                // chart's TradeView loads — so a shape drawn on Chat is on the
                // canvas the moment the trader switches back (no refresh).
                const dockSid = chatStore.getActiveId() || req.sessionId || 'chat-surface';
                return executeChatSurfaceChartTool(call, { sessionId: dockSid, symbol: req.symbol, interval: req.interval });
            }
            // A proposed settlement fix. The shared executor validates and
            // RECORDS the proposal; this sink then attaches it to THIS
            // conversation row via req.patch — the store the transcript reads —
            // so the card actually renders. The row is untouched until the
            // trader confirms, and the confirm goes through App's journal
            // handlers, not through anything here.
            if (call.name === 'correct_trade_outcome' || call.name === 'update_trade' || call.name === 'close_trade' || call.name === 'propose_risk_change' || call.name === 'propose_strategy_activation'
                || call.name === 'propose_session_plan' || call.name === 'propose_rule_change'
                || call.name === 'propose_ai_setting_change' || (call.name === 'propose_self_change' && call.arguments?.kind === 'setting')
                || call.name === 'get_setup_history_stats' || call.name === 'playbook_attribution' || call.name === 'get_trade_log' || call.name === 'risk_state') {
                const { executeDeskTool } = await import('../analysis/DeskToolsService');
                const result = await executeDeskTool(call, {
                    defaultSymbol: req.symbol ?? null,
                    allowedTools: CHAT_SURFACE_TOOLS,
                    trades: req.trades,
                });
                if (result.ok) {
                    if (call.name === 'correct_trade_outcome') {
                        const { pendingSettlementCorrection } = await import('./settlementCorrection');
                        const tradeId = typeof call.arguments?.tradeId === 'string' ? call.arguments.tradeId : '';
                        const proposal = pendingSettlementCorrection(tradeId);
                        if (proposal) req.patch(m => ({ ...m, settlementCorrection: proposal }));
                    } else if (call.name === 'propose_risk_change') {
                        const { pendingRiskChange } = await import('./riskChangeProposal');
                        const target = typeof call.arguments?.target === 'string' ? call.arguments.target : '';
                        const proposal = pendingRiskChange(target as never);
                        if (proposal) req.patch(m => ({ ...m, riskChange: proposal }));
                    } else if (call.name === 'propose_ai_setting_change' || (call.name === 'propose_self_change' && call.arguments?.kind === 'setting')) {
                        const { pendingAiSettingChange } = await import('./aiSettingProposal');
                        const target = typeof call.arguments?.target === 'string' ? call.arguments.target : '';
                        const proposal = pendingAiSettingChange(target as never);
                        if (proposal) req.patch(m => ({ ...m, aiSettingChange: proposal }));
                    } else if (call.name === 'propose_session_plan') {
                        const { pendingSessionPlan } = await import('./sessionPlan');
                        const key = typeof call.arguments?.dateKey === 'string' ? call.arguments.dateKey : undefined;
                        const proposal = pendingSessionPlan(key) ?? pendingSessionPlan();
                        if (proposal) req.patch(m => ({ ...m, sessionPlan: proposal }));
                    } else if (call.name === 'propose_rule_change') {
                        const { pendingRuleProposal } = await import('../learning/candidateRuleLoop');
                        // Key the lookup on the SAME pattern the tool just
                        // proposed — an unkeyed read returned the oldest
                        // pending rule and attached a stale card to the new row.
                        const key = typeof call.arguments?.patternKey === 'string' ? call.arguments.patternKey : undefined;
                        const proposal = pendingRuleProposal(key);
                        if (proposal) req.patch(m => ({ ...m, ruleProposal: proposal }));
                    } else if (call.name === 'get_setup_history_stats' || call.name === 'playbook_attribution'
                        || call.name === 'get_trade_log' || call.name === 'risk_state') {
                        // P-5's rendering half on the pipeline path: the stats
                        // receipt becomes a card snapshot on the canonical row.
                        // `result` was already executed at the top of THIS
                        // branch — a second call used to mint two tool rows for
                        // one model call and could return a different payload.
                        if (result.ok) {
                            const { statsCardFromReceipt } = await import('./statsCard');
                            const card = statsCardFromReceipt(call.name, result.content);
                            if (card.ok) req.patch(m => ({ ...m, statsCard: card.snapshot }));
                        }
                        return result;
                    } else if (call.name === 'propose_strategy_activation') {
                        const { pendingStrategyActivation } = await import('./strategyActivation');
                        const slug = typeof call.arguments?.slug === 'string' ? call.arguments.slug : '';
                        const proposal = pendingStrategyActivation(slug.trim());
                        if (proposal) req.patch(m => ({ ...m, strategyActivation: proposal }));
                    } else {
                        const { pendingTradeAction } = await import('./tradeActionProposal');
                        const planId = typeof call.arguments?.planId === 'string' ? call.arguments.planId : '';
                        const proposal = pendingTradeAction(planId);
                        if (proposal) req.patch(m => ({ ...m, tradeAction: proposal }));
                    }
                }
                return result;
            }
            if (call.name !== 'present_trade') return null;
            const mintedRef: { proposal: import('./proposedTrade').TradeProposal | null } = { proposal: null };
            const result = await runPresentTrade(
                {
                    call,
                    symbol: req.symbol || call.arguments?.symbol?.toString() || 'BTCUSDT',
                    interval: req.interval,
                    trades: req.trades,
                    drawnPrice: null,
                    crossCanvas: false,
                    canvasNote: '',
                    // This home has no chart to arm a level-watch against, so the
                    // receipt says "NO level-watch is armed" instead of promising
                    // a [HARNESS SIGNAL]. Explicit, not inferred from a missing
                    // callback: the watch is unavailable HERE, not unwired.
                    watchable: false,
                    planMode,
                },
                {
                    setProposal: proposal => {
                        mintedRef.proposal = proposal;
                        req.patch(m => ({ ...m, proposal }));
                    },
                    setGate: gate => req.patch(m => (m.proposal ? { ...m, proposal: { ...m.proposal, gate } } : m)),
                    // A Stop on this turn cancels its own gate scan: a verdict
                    // that arrives for a run the trader cut must not resurrect
                    // the card it was capped for.
                    onAbort: fn => req.signal.addEventListener('abort', fn, { once: true }),
                    // The training corpus hears the plan from the structured
                    // path (see ToolTurnRequest.capturePlan).
                    onCapturePlan: p => {
                        planCapture.planId = p.planId;
                        planCapture.symbol = p.symbol;
                        planCapture.playbookId = p.playbookId;
                    },
                    onCaptureSnapshot: snap => { planCapture.snapshot = snap; },
                },
            );
            // Conditional verification loop (D2) on Chat surface too: fire 1-pass
            // LLM adversary critique strictly when >= 2 conflict flags fire.
            if (mintedRef.proposal?.planId) {
                const reviewed = mintedRef.proposal;
                const conflictFlags = reviewed.conflictFlags ?? [];
                const reviewedPlan = {
                    planId: reviewed.planId!,
                    symbol: reviewed.symbol,
                    direction: reviewed.direction,
                    entry: reviewed.entry,
                    stopLoss: reviewed.stopLoss,
                    takeProfits: reviewed.takeProfits,
                };
                if (conflictFlags.length < 2) {
                    const clearAdversary = {
                        verdict: 'APPROVE' as const,
                        objections: [] as string[],
                        invalidationCheck: 'Deterministic 5-check conflict sensor clear (<2 flags); LLM critique skipped.',
                        at: Date.now(),
                        plan: reviewedPlan,
                    };
                    req.patch(m => (m.proposal && m.proposal.planId === reviewed.planId
                        ? { ...m, proposal: { ...m.proposal, adversary: clearAdversary } }
                        : m));
                } else {
                    // The turn's live context is the REQUEST's coin; the plan
                    // may name another. Its own mark or none, never borrowed.
                    void import('./adversaryReview').then(ar => ar.runAdversaryReview({
                        plan: reviewedPlan,
                        markPrice: liveCtx && sameSymbol(liveCtx.symbol, reviewedPlan.symbol)
                            ? liveCtx.markPrice
                            : liveMarkForSymbol(reviewedPlan.symbol),
                        atr: null,
                        candles: [],
                        calibration: null,
                        conflictFlags,
                    })).then(review => {
                        const adversary = { ...review, plan: reviewedPlan };
                        req.patch(m => (m.proposal && m.proposal.planId === reviewed.planId
                            ? { ...m, proposal: { ...m.proposal, adversary } }
                            : m));
                    }).catch(() => { /* absent review is honest */ });
                }
            }
            return result;
        },
    };

    // A caller that brings its own mandate (a persona, a room note) gets it
    // verbatim and NO skill record: nothing was injected that it did not ask
    // for, and a row claiming skills it never saw is worse than a silent row.
    const allInstalledSkills = listSkillFiles();
    const skillStatuses = cachedSkillStatusRows();
    const slashSkillInv = typeof req.prompt === 'string'
        ? parseSlashSkillInvocation(
            req.prompt,
            allInstalledSkills
                .filter(sk => skillStatuses[sk.slug]?.status !== 'archived')
                .map(sk => sk.slug),
        )
        : null;
    const invokedSkill = slashSkillInv ? getSkill(slashSkillInv.slug) : null;
    if (invokedSkill) {
        void touchSkillUsage(invokedSkill.slug).catch(() => { /* best-effort */ });
    }
    const initialViewedSkills = invokedSkill
        ? [{ slug: invokedSkill.slug, body: invokedSkill.body, version: invokedSkill.version }]
        : undefined;
    const invokedSkillBlock = invokedSkill
        ? `[INVOKED PLAYBOOK — /${invokedSkill.slug} (${invokedSkill.name}, v${invokedSkill.version}) — loaded deterministically by slash trigger]\n${invokedSkill.body}`
        : '';
    const effectivePrompt = invokedSkill && typeof req.prompt === 'string'
        ? (slashSkillInv?.rest || `Apply /${invokedSkill.slug}${req.symbol ? ` to ${req.symbol}` : ''}.`)
        : req.prompt;

    const liveCtx = req.symbol ? collectLiveMarketContextForSymbol(req.symbol, { interval: req.interval }) : null;
    const liveTapeTail = liveCtx
        ? formatLiveTapeHeader({
            symbol: liveCtx.symbol,
            interval: req.interval ?? null,
            markPrice: liveCtx.markPrice,
            session: liveCtx.session,
            regime: liveCtx.regime,
            regimesByTf: liveCtx.regimesByTf,
            fundingRate: liveCtx.fundingRate,
            paperHeat: liveCtx.paperHeat,
            equityBasis: liveCtx.equityBasis,
        })
        : '';
    const scopedTail = liveCtx
        ? evaluateScopedRules({
            regime: liveCtx.regime,
            fundingRate: liveCtx.fundingRate,
            dailyDrawdownPct: liveCtx.dailyDrawdownPct,
            killSwitchActive: liveCtx.killSwitchActive,
            maxDailyDrawdownPct: liveCtx.maxDailyDrawdownPct,
        }).promptTailBlock
        : '';
    const skillRoutingTail = liveCtx
        ? routeSkillsForContext(
            allInstalledSkills
                .filter(sk => !invokedSkill || sk.slug !== invokedSkill.slug)
                .map(sk => ({
                    slug: sk.slug,
                    name: sk.name,
                    description: sk.description,
                    content: sk.file.content,
                    status: skillStatuses[sk.slug]?.status,
                    formatIssues: skillFormatIssues(sk.file.content).map(i => i.what),
                })),
            {
                symbol: liveCtx.symbol,
                session: liveCtx.session,
                nowMs: liveCtx.nowMs,
                regime: liveCtx.regime,
                fundingRate: liveCtx.fundingRate,
                dailyDrawdownPct: liveCtx.dailyDrawdownPct,
                killSwitchActive: liveCtx.killSwitchActive,
            },
        ).promptTailBlock
        : '';
    const memoryRecallTail = liveCtx && req.memoryEnabled !== false
        ? selectPreTurnMemories({
            symbol: liveCtx.symbol,
            session: liveCtx.session,
            regime: liveCtx.regime,
            memoryMd: getCachedCuratedMemorySnapshot().memoryMd,
            profileEntries: listProfileMemories(),
            maxItems: 3,
        }).promptTailBlock
        : '';
    const failureRecallTail = liveCtx && req.memoryEnabled !== false
        ? selectFailureEpisodes({
            symbol: liveCtx.symbol,
            session: liveCtx.session,
            regime: liveCtx.regime,
            declines: listDeclines(),
            immediateStopOuts: autopsyRowsFromSignals(readSignals()).map(r => ({
                id: r.id,
                symbol: r.symbol,
                direction: r.direction,
                outcomeR: r.outcomeR,
                mfeR: r.mfeR,
                regime: r.regime,
                session: classifyUtcSession(r.openedAtMs),
                closedAtMs: r.closedAtMs,
                playbook: r.playbook,
            })),
            maxItems: 2,
        }).promptTailBlock
        : '';
    // Same layout as the dock (chatTurnRunner): facts in trust order first,
    // the turn's directive (Plan Mode) last, next to the question it governs.
    const dynamicTailBlocks = [
        liveTapeTail,
        scopedTail,
        skillRoutingTail,
        memoryRecallTail,
        failureRecallTail,
        invokedSkillBlock,
        planMode ? PLAN_MODE_MANDATE : '',
    ].filter(Boolean);
    const prompt = req.systemPrompt
        ? {
            text: [req.systemPrompt, ...dynamicTailBlocks].filter(Boolean).join('\n\n'),
            skills: [] as string[],
        }
        : chatSurfaceSystemPrompt({
            sessionKey: req.sessionId,
            memoryEnabled: req.memoryEnabled !== false,
            strategiesEnabled: req.strategiesEnabled !== false,
            windowTokens: req.config ? resolveContextWindow(req.config).tokens : undefined,
            promptProfile: resolveEffectivePromptProfile(req.config),
            // Only the trader's own line is matched — see the note in
            // `surfacePromptWith`. A caller that brought its own mandate gets
            // that mandate verbatim and no hint.
            matchText: typeof effectivePrompt === 'string' ? effectivePrompt : undefined,
            dynamicTailBlocks,
        });

    // A FULL ANALYSIS (stage 20f) is an instruction, not a keyword: the trader
    // pressed the button, so the seat is told to check the tape, and the turn is
    // checked afterwards for whether it actually did.
    // Retrieved context the caller assembled for THIS run (the trader's closed
    // trade lessons, skill-veto prose, notebook bodies, the predicate note). It
    // rides the SYSTEM prompt because a seat reads the user role as the trader
    // speaking, and because it is guidance rather than a request. Capped here so
    // a runaway retrieval cannot crowd out the chart.
    const extraContext = (req.extraContext ?? '').trim();
    const contextBlock = extraContext
        ? `\n\n## What you already know about this trader\n${extraContext.slice(0, EXTRA_CONTEXT_CHAR_CAP)}${
            extraContext.length > EXTRA_CONTEXT_CHAR_CAP ? '\n… (retrieved context truncated)' : ''
        }`
        : '';
    const rawSystemText = applyGroundingMandate(`${prompt.text}${contextBlock}`, req.requireTools === true);
    const surfaceSplitIdx = rawSystemText.indexOf('\n\n**SKILLS');
    const prefixKey = surfacePrefixKey(req.sessionId);
    const sentHistoryChars = (req.history ?? []).reduce((n, m) => n + m.text.length, 0)
        + (req.threadSummary ?? '').length;
    const stableSurface = surfaceSplitIdx > 0
        ? prepareStableSystemPrompt(prefixKey, rawSystemText.slice(0, surfaceSplitIdx), [
            { key: 'dynamic_context', content: rawSystemText.slice(surfaceSplitIdx + 2) },
        ], sentHistoryChars)
        : prepareStableSystemPrompt(prefixKey, rawSystemText, [], sentHistoryChars);
    const systemText = stableSurface.system;
    const baseSurfaceMessages = chatSurfaceTurnMessages(req.history, effectivePrompt, req.image, req.config.selectedModel, systemText, req.threadSummary);
    const surfaceMessages = stableSurface.delta
        ? [...baseSurfaceMessages.slice(0, -1), { role: 'user' as const, content: stableSurface.delta }, baseSurfaceMessages[baseSurfaceMessages.length - 1]]
        : baseSurfaceMessages;
    let sawMarketTool = false;
    const tracked: ToolTurnEvents = {
        ...events,
        // Name, not display line: `present_trade` renders as a call like any
        // other, but it reads nothing — and neither does a memory read, a
        // skill edit, or `decline_trade`. Only an explicit market-read set
        // satisfies "checked the tape"; anything else would let a plan from
        // memory pass the very check that exists to catch it.
        addToolCall: name => { if (isMarketReadTool(name)) sawMarketTool = true; },
    };
    // The truncation tally is per-RUN, and this is the run. Without a window
    // open, `recordFinishReason` counts nothing and a provider that stopped
    // at the token ceiling is indistinguishable from one that finished — a
    // truncated body is a SUCCESS-shaped response, so nothing else in the
    // transport reports it. Bracket the turn so the notice below is a
    // measured fact, not a guess from a missing sentence.
    // The bracket hands this run ITS OWN recorder, and the transport prefers it
    // over the process-wide tally — so a second turn elsewhere can no longer
    // reset this one's counters (the 2026-10-27 audit L-7).
    const { value: out, summary } = await withTruncationWindow(async (recordFinishReason) => await runToolTurn({
        config: req.config,
        messages: surfaceMessages,
        signal: req.signal,
        startedAt: req.startedAt,
        effort: resolveComposerEffort(req.effort, 'tradingDecision'),
        transport: {
            ...transport,
            ...(initialViewedSkills ? { initialViewedSkills } : {}),
            onFinishReason: recordFinishReason,
        },
        events: tracked,
        memoryEnabled: req.memoryEnabled !== false,
        lastUserMessage: typeof effectivePrompt === 'string' ? effectivePrompt : undefined,
        capturePlan: () => (planCapture.planId
            ? { planId: planCapture.planId, symbol: planCapture.symbol ?? '', playbookId: planCapture.playbookId, snapshot: planCapture.snapshot }
            : null),
    }));
    recordToolTurnUsage({
        startedAt: req.startedAt,
        workedMs: out.workedMs,
        modelId: req.config.selectedModel,
        usage: out.usage,
        usageCalls: out.usageCalls,
        answer: out.text,
        rates: {
            inputUsdPer1k: req.config.inputUsdPer1k,
            outputUsdPer1k: req.config.outputUsdPer1k,
        },
    });
    // A cut-off answer is said out loud, on the row it belongs to, BEFORE the
    // "nothing looked up" notice: that notice is about the TOOLS, this one is
    // about the ANSWER being incomplete, and a trader reading the row must not
    // mistake a truncated analysis for a complete one. A RECOVERED run is
    // exempt: the loop repaired the ceiling-hit (re-ask or continuation) and
    // returned a whole answer, so warning about it would be noise.
    const cutOff = out.recoveredFromTruncation ? '' : truncationNotice(summary);
    let final: ToolTurnOutcome = out;
    if (cutOff) {
        final = {
            ...out,
            notice: out.notice ? `${cutOff} ${out.notice}` : cutOff,
        };
    } else {
        // The honest notice, on the row it belongs to: an answer that looked up
        // nothing must not read like one that looked something up. A stopped
        // turn is excluded — the trader cut it, the seat did not skip the tape.
        // Pass 5: a plain Chat turn that ignored the injected mandate and came
        // back with a scan-shaped fabrication is flagged as UNGROUNDED; an
        // explicit Full analysis turn keeps its existing honest wording.
        const grounding = groundingNotice({
            fullAnalysis: req.fullAnalysis === true,
            requireTools: req.requireTools === true,
            sawMarketTool,
            interrupted: out.interrupted,
            answer: out.text,
        });
        if (grounding) final = { ...out, notice: grounding };
        // The numbers in the prose, checked in code against the live mark and
        // the stated direction (O-162). Silent unless something is plainly wrong.
        // Judged against the coin the levels are about: a presented plan names
        // its own symbol, and the mark must be that coin's or none.
        const judgedSymbol = planCapture.symbol || req.symbol || null;
        const judgedMark = judgedSymbol && liveCtx && sameSymbol(liveCtx.symbol, judgedSymbol)
            ? liveCtx.markPrice
            : liveMarkForSymbol(judgedSymbol);
        const implausible = plausibilityNotice({
            answer: out.text,
            mark: judgedMark ?? null,
            symbol: judgedSymbol,
            interrupted: out.interrupted,
        });
        if (implausible) final = { ...final, notice: final.notice ? `${final.notice} ${implausible}` : implausible };
    }
    // FIRE-AND-FORGET on the SETTLED turn, off the streaming critical path.
    // The dock does this from `maybeReviewSessions` in chatTurnRunner; until
    // this hook existed a Chat-surface turn never fed the review or the Dream,
    // so the two homes disagreed about which sessions counted as experience.
    // A stopped/steered turn is not a lesson: nothing settled to learn from.
    // A memory-off chat (`req.memoryEnabled === false`) feeds NO post-turn
    // learning either, the same rule the dock applies to `ChatSession.memoryOff`:
    // nothing from it may become a memory, a skill or a lesson.
    if (!final.interrupted && !final.steered && req.memoryEnabled !== false) {
        const skillsUsed = toolLines
            .map(line => /(?:skill_view|skill_reader|read_skill)\D*([a-z0-9][a-z0-9-]*)/i.exec(line)?.[1] ?? '')
            .filter(s => s.length > 0);
        if (skillsUsed.length > 0) {
            req.patch(m => ({ ...m, injectedSkills: skillsUsed }));
        }
        void maybeRunAgentLearningPass({
            sid: req.sessionId ?? 'chat-surface',
            userMessage: typeof req.prompt === 'string' ? req.prompt : '',
            assistantMessage: final.text,
            toolCallCount: toolNames.length || toolLines.length,
            skillsUsed,
        }).catch(() => { /* a learning pass never breaks a turn */ });
        void maybeRunMemoryDreamIfDue().catch(() => { /* best-effort */ });
    }
    return final;
};
