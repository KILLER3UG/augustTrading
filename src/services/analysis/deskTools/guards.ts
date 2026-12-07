import { DeskToolCall, DeskToolResult } from './types';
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

export const MAX_TOOL_CONTENT_CHARS = 12_000;

/** Per-tool result budgets — the compendium tools legitimately carry more. */
export const TOOL_BUDGETS: Record<string, number> = {
    get_market_packet: 6000,
    run_screener: 4000,
    // A ranked shortlist carries per-coin reasons, so the 12k default would
    // cut the LAST candidates off silently — the model would think the
    // market had fewer qualifying setups than the scan measured.
    find_best_setups: 4000,
    get_all_timeframes: 8000,
    // 60 OHLCV rows are ~64 chars each on a six-figure instrument, so 60 rows
    // is ~3.8k BEFORE the order-book block, the drawing notes and the header.
    // At a 2400 cap (the folklore default; the real default is now 12k) the tool lost roughly 23 of the 60 candles it
    // advertises, on every call, with nothing marking the loss — the seat
    // believed it was reading a full chart. 8000 holds the whole read.
    // A seat that still overflows gets a spill receipt naming
    // read_tool_output, which is only offered to seats that can call it
    // (see spillReceiptAllowed).
    get_chart_view: 8000,
    // A 20-row journal read is the whole point of the tool, so it must arrive
    // whole: a row is `2026-10-04T14:32:07.000Z BTCUSDT Long LOSS · +180.0% ·
    // -1.20R · breakout · [moved_stop]` ≈ 90 chars, plus the JSON quotes,
    // indentation and the tally line. Twenty rows measured ~2.7k, which the
    // 2400 cap would have cut to 17 rows SILENTLY to the seat — the exact
    // failure the get_chart_view budget exists to prevent.
    get_trade_log: 4000,
    // The self-change audit reads as rows, and a row the seat never saw is a
    // change it cannot revert. Measured on a ledger with a config row, a
    // promoted prompt row and a reverted row: 8 rows = 1,733 chars, widest row
    // 259 (`- <id> [<status> · <actor>] <target>: now <50> (was <50>; asked:
    // <80>) · <evidence>`), so the all-widest payload is ~2.3k — which a 2,400
    // default would cut, silently dropping the oldest change off the list.
    list_self_changes: 2600,
    // The publishable block rides INSIDE this result: a clip that cut it in
    // half would leave the model copying a malformed fence, which the card
    // parser drops. Sized for the whole level list + block with headroom.
    get_key_levels: 4000,
    // The market-structure tools return one uniform JSON envelope. A session
    // profile with its bins and the auction-state composite are the widest
    // payloads; 3600 holds either whole with headroom (a 2400 cap
    // would silently truncate the bin list — the exact silent-loss failure
    // the get_chart_view budget exists to prevent).
    volume_profile: 3600,
    auction_state: 3600,
    // A 5-session naked-POC scan and a 20-bar order-flow window measure
    // ~2.5–3k with the envelope; the default would clip the LAST levels.
    naked_pocs: 3000,
    order_flow: 3000,
    effort_vs_result: 3000,
    vwap: 2400,
    get_regime: 3400,
    trade_math: 2600,
    // P1 family — same reasoning as the P0 envelopes: a structure read with
    // its level list must not lose its tail to the default clip.
    swing_structure: 3800,
    liquidity: 3200,
    imbalances: 3000,
    sr_zones: 3000,
    wyckoff_events: 3000,
    // The journal reads: a base rate is one object, risk state is small —
    // the default would do, but the open-plan row list is the tail a clip
    // would drop, and an unseen open position is the dangerous kind of cut.
    setup_base_rate: 2600,
    // Nine detector rows, each with its interval and thin flag; a clip would
    // drop the LAST detectors off the table silently.
    playbook_attribution: 3000,
    risk_state: 3000,
    // Both proposal receipts name every field the card prints. A 2,400 cap
    // keeps the full reason/list set without the artifact spill on a normal
    // call, and matches the other gated proposal tools' budget.
    propose_session_plan: 2400,
    propose_rule_change: 2400,
    // The P2 composites: four sub-reads plus series-depth notes ride one
    // envelope; the default would cut the liquidation/positioning tails.
    derivatives_state: 3600,
    btc_relative: 2800,
    // A playbook scan carries per-match evidence lists — the tail a clip
    // would drop is exactly the receipts the seat is told to quote.
    scan_playbooks: 3200,
    setup_replay: 3200,
    divergences: 3200,
    spot_vs_perp: 2600,
    scout_market: 1800,
    // The meta-label read: a verdict with its reasons — the reasons ARE the
    // payload; a clip that cut them would leave a naked verdict.
    meta_label: 2800,
    // The review payloads: a weekly/monthly report and the per-trade record.
    // Unlisted tools ran under the 12k default; 4000 holds a report whole
    // and marks the tool as capped deliberately.
    run_review: 4000,
    // The remaining unlisted tools, named so none of them silently rides the
    // 12k default: the setup scanner is bounded by its detector count (60
    // bars in), the projection prints 5 checkpoints, and the studies read
    // returns formatted values only.
    scan_setups: 4000,
    project_future_price: 2400,
    get_chart_studies: 3000,
    get_setup_history_stats: 2600,
    // The curated-memory receipt: it names the target, the applied count and
    // the usage — a clip would hide the one number the agent consolidates on.
    memory: 1600,
    // A session-search digest carries whole hits (excerpt + neighbors); a
    // clip mid-hit would read as a truncated quote, so the digest stops at a
    // whole hit and says what was withheld.
    session_search: 3000,
    // A skill_manage receipt names the refusal reasons (sections, unknown
    // tools, duplicates) — the agent needs all of them to fix the write.
    skill_manage: 2400,
    // The plan receipt is a compact checklist echo — small, whole, and never
    // a place to hide a step behind a clip.
    update_plan: 800,
    // Paper receipts must arrive WHOLE: a clipped refusal would hide the
    // risk number that explains it, and a clipped fill would hide the fee.
    paper_account: 2200,
    paper_order: 1600,
};

/**
 * Tool-result budget: shrink the array fields models actually skim (walls,
 * liquidation events) to their top entries by size, then hard-cap the total.
 * Keeps the JSON shape intact so prompts that reference fields stay valid.
 * `tailReserve` holds back room at the END of the cap for text appended
 * AFTER budgeting (the get_market_packet live stamps) — otherwise a full
 * packet's hard-cap slice would chop the "this is now" marks off.
 */
/**
 * Whether a clipped result may promise a read-back.
 *
 * The receipt is an offer to call `read_tool_output`, so it is only honest for a
 * seat that can actually see that tool: seats with an allow-list (the bot role
 * presets, the arbiter) get a filtered surface, and a promise they cannot keep
 * is worse than the plain "MISSING, not absent" line — it invites a wasted round
 * of the very budget this file exists to protect.
 */
export const spillReceiptAllowed = (allowedTools?: SeatToolGrant): boolean =>
    seatAllows(allowedTools, 'read_tool_output');

/**
 * The ONE home for the allow-list polarity.
 *
 * A seat's grant is a LIST of names, the literal 'all', or nothing:
 *
 *   - a LIST: exactly those names. An EMPTY list grants nothing.
 *   - 'all': the full toolset, said out loud, by whoever configured the seat.
 *   - undefined: NOTHING.
 *
 * WHY THE DEFAULT IS NOTHING. It used to read "an absent or empty list means
 * the seat is UNRESTRICTED", so a caller that forgot to pass a list got the
 * whole desk: every market read, the memory writers, `skill_write`,
 * `repo_edit`, `propose_self_change` and the trader's forged tools. Nobody
 * had decided that - it just happened to whoever forgot. The seat that wants
 * the full toolset now says 'all', and a missing grant is a missing grant.
 *
 * `seatIsRestricted` is for callers that widen a restricted list,
 * `seatAllows` for callers that test one name. It had been hand-copied five
 * times in three shapes (the executor's deny-form, the offer-time filter,
 * the forged-call refusal, the chart-tool filter and the mail/panel merge),
 * which is how the same sentence drifts - so both readings live here, once.
 */
export const seatIsRestricted = (grant: SeatToolGrant | undefined): grant is readonly string[] =>
    Array.isArray(grant);

export const seatAllows = (grant: SeatToolGrant | undefined, name: string): boolean => {
    if (grant === 'all') return true;
    if (!Array.isArray(grant)) return false;
    if (grant.includes(name)) return true;
    return (name === 'skill_reader' || name === 'read_skill') && grant.includes('skill_view');
};

/** MCP tools are trader-configured, so only a full or unrestricted seat may
 *  see or call them. A restricted list (adversary, background review, or a
 *  goal-narrowed seat) never gains them by name. */
export const seatAllowsMcp = (grant: SeatToolGrant | undefined): boolean =>
    grant === undefined || grant === 'all';

/**
 * Cut `body` to at most `visible` characters without breaking it.
 *
 * A raw `slice` can land mid-object and hand the model syntactically broken
 * JSON — the one outcome it cannot recover from, because it cannot tell a
 * clipped result from a broken one, so it never re-reads the rest. The
 * order-book path avoids this by down-sampling its own arrays before the cap
 * is applied; every other tool that outgrows the cap reaches here, so for a
 * JSON object we shed whole top-level fields and trim arrays, recording what
 * went in `_omitted` and the notice in `_clip`. Non-reshapable payloads keep
 * the long-standing text cut, and the caller appends the notice after.
 */
export function clipWithinBudget(body: string, visible: number, noteText: string): string {
    if (body.length <= visible) return body;
    if (visible <= 0) return '';
    try {
        const parsed = JSON.parse(body) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const obj = { ...(parsed as Record<string, unknown>) };
            const dropped: Record<string, number> = { ...(obj._omitted as Record<string, number> | undefined ?? {}) };
            // Track "we actually changed the shape" explicitly. Comparing the
            // shaped string against a re-serialization of the object we just
            // mutated used to decide this, which was true for the wrong reason.
            let changed = false;
            let shaped = JSON.stringify(obj, null, 2);
            while (shaped.length > visible) {
                const keys = Object.keys(obj).filter(k => k !== '_omitted');
                if (keys.length === 0) break;
                if (keys.length === 1) {
                    // Last field standing. Halve its largest array before
                    // dropping it — the study the model asked for is the whole
                    // point of the call, and the spill receipt pages the rest
                    // anyway, so a degraded answer beats an empty one.
                    const only = keys[0];
                    const holder = obj[only];
                    if (holder && typeof holder === 'object' && !Array.isArray(holder)) {
                        const record = holder as Record<string, unknown>;
                        const arrKey = Object.keys(record)
                            .filter(k => Array.isArray(record[k]) && (record[k] as unknown[]).length > 1)
                            .sort((a, b) => (record[b] as unknown[]).length - (record[a] as unknown[]).length)[0];
                        if (arrKey) {
                            const arr = [...(record[arrKey] as unknown[])];
                            const keep = Math.ceil(arr.length / 2);
                            dropped[`${only}.${arrKey}`] = arr.length - keep;
                            arr.length = keep;
                            record[arrKey] = arr;
                            changed = true;
                            shaped = JSON.stringify({ ...obj, _omitted: dropped }, null, 2);
                            continue;
                        }
                    }
                }
                // Drop the SMALLEST field: the payload is almost always the
                // biggest key (that is why the result overflowed), and the
                // small metadata around it (symbol, interval, bars) is what
                // gives way.
                let smallest = keys[0];
                for (const k of keys) {
                    if (JSON.stringify(obj[k] ?? null).length < JSON.stringify(obj[smallest] ?? null).length) smallest = k;
                }
                dropped[smallest] = JSON.stringify(obj[smallest] ?? null).length;
                delete obj[smallest];
                changed = true;
                shaped = JSON.stringify({ ...obj, _omitted: dropped }, null, 2);
            }
            // Prefer the shape-preserving result whenever it actually reshaped
            // something. An earlier version also required it to fit `visible`,
            // and that condition abandoned a VALID result for a truncated one
            // the moment the `_clip`/`_omitted` metadata pushed it a few
            // characters over — trading a parseable body for broken JSON,
            // which is the exact failure this function exists to prevent.
            // Slightly over the visible budget is the caller's to bound.
            if (changed) {
                return JSON.stringify({ ...obj, _clip: noteText, _omitted: dropped }, null, 2);
            }
            // Nothing could be reshaped (e.g. one huge scalar like
            // `{"blob": "…"}`): the honest clip is the raw cut plus the
            // trailing notice the caller appends — the long-standing contract
            // for that case.
        }
    } catch {
        // Not a JSON object — fall through to the line-boundary cut.
    }
    const head = body.slice(0, visible);
    const lastBreak = head.lastIndexOf('\n');
    return lastBreak > 0 ? head.slice(0, lastBreak) : head;
}

export const budgetToolContent = (
    name: string,
    content: string,
    tailReserve = 0,
    canReadBack = true,
    artifactOwner = '',
): string => {
    if (name === 'skill_index' || name === 'skill_view' || name === 'skill_reader' || name === 'read_skill') return content;
    const spillable = canReadBack && !isReadBackTool(name);
    let out = content;
    if (name === 'get_order_book' || name === 'get_liquidations') {
        try {
            const parsed = JSON.parse(out) as Record<string, unknown>;
            // How many levels/records the down-samples below discarded. The
            // model must be able to tell "the book is thin" from "you are
            // showing me 8 of 100 levels".
            const dropped: Record<string, number> = {};
            const countDropped = (key: string, arr: unknown, kept: number): void => {
                if (Array.isArray(arr) && arr.length > kept) {
                    dropped[key] = arr.length - kept;
                }
            };
            const topByUsd = (arr: unknown, n: number): unknown =>
                Array.isArray(arr)
                    ? [...arr]
                        .sort((a, b) => (Number((b as { usdValue?: unknown })?.usdValue) || 0) - (Number((a as { usdValue?: unknown })?.usdValue) || 0))
                        .slice(0, n)
                    : arr;
            if (name === 'get_order_book') {
                countDropped('buyWalls', parsed.buyWalls, 5);
                countDropped('sellWalls', parsed.sellWalls, 5);
                parsed.buyWalls = topByUsd(parsed.buyWalls, 5);
                parsed.sellWalls = topByUsd(parsed.sellWalls, 5);
                // The ladders are best-first, so a handful of near levels is the
                // entire decision surface. Left at 100 they put the payload at
                // ~3.9k against a 2.4k cap, and the hard slice below then hands
                // the model BROKEN JSON -- which this function's own comment
                // promises not to do. 8 levels each, not 12: the body is
                // pretty-printed, so each level costs ~65 chars and 12 still
                // landed a hair over the cap (measured 2413).
                const nearest = (arr: unknown): unknown =>
                    Array.isArray(arr) ? arr.slice(0, 8) : arr;
                countDropped('bids', parsed.bids, 8);
                countDropped('asks', parsed.asks, 8);
                parsed.bids = nearest(parsed.bids);
                parsed.asks = nearest(parsed.asks);
            } else {
                countDropped('recentEvents', parsed.recentEvents, 10);
                parsed.recentEvents = Array.isArray(parsed.recentEvents) ? parsed.recentEvents.slice(0, 10) : parsed.recentEvents;
            }
            // Record the omissions INSIDE the JSON rather than as a text
            // trailer, so a consumer that parses this result still can.
            if (Object.keys(dropped).length > 0) {
                parsed._omitted = dropped;
            }
            out = JSON.stringify(parsed, null, 2);
        } catch {
            // Not JSON (error text) — fall through to the char cap.
        }
    }
    const cap = Math.max(0, (TOOL_BUDGETS[name] ?? MAX_TOOL_CONTENT_CHARS)
        // Carve the receipt out of the cap BEFORE it is applied, never append it
        // after: callers size `tailReserve` so their live-price stamps land
        // inside the budget, and a trailer bolted on afterwards would break the
        // very promise that reserve exists to keep.
        - Math.max(0, tailReserve)
        - (spillable ? RECEIPT_CHARS : 0));
    if (out.length > cap) {
        // Name the loss. A bare "…[truncated]" let a 4-level view of a 100-level
        // book read as "the book is thin" — the model cannot tell a clipped
        // result from a complete one, so it never re-calls for the rest.
        const note = (visible: number) =>
            `\n${clipNote({
                source: name,
                kept: visible,
                total: out.length,
                guidance: 'treat unlisted levels as unknown, not zero',
            })}`;
        // Carve the notice out of the cap instead of appending past it: callers
        // size `tailReserve` so their own stamps survive inside the budget, and
        // a trailer that overflowed the cap would defeat exactly that.
        const visible = Math.max(0, cap - note(cap).length);
        const clipped = clipWithinBudget(out, visible, note(visible).slice(1));
        // The clip is parseable JSON when the clipper could reshape it (it
        // carries the notice as `_clip`); otherwise it is a text body and gets
        // the notice as a trailer. Decide by whether it PARSES, not by its
        // first character — a raw cut of a JSON payload also starts with `{`.
        const isJson = (() => {
            try { JSON.parse(clipped); return true; } catch { return false; }
        })();
        out = isJson ? clipped : `${clipped}${note(visible)}`;
        if (out.length > cap) {
            // The only way a parseable body still exceeds the cap is the
            // `_clip`/`_omitted` metadata on a body that just fits. Trim the
            // note, NOT the JSON — cutting here would re-break what the
            // clipper just made whole.
            if (isJson) {
                try {
                    const obj = JSON.parse(out) as Record<string, unknown>;
                    out = JSON.stringify({ ...obj, _clip: MINIMAL_CLIP_NOTE }, null, 2);
                } catch {
                    out = `${out.slice(0, visible)}\n${MINIMAL_CLIP_NOTE}`;
                }
            } else {
                // Degenerate cap (tiny budget, large reserve): keep the size
                // promise over the message.
                out = `${out.slice(0, visible)}\n${MINIMAL_CLIP_NOTE}`;
            }
        }
        // ...and now it can be got back. The artifact holds the DESK's own
        // payload, before the array down-sampling above, so paging through it
        // reaches the levels that were dropped rather than the ones that were
        // merely clipped. `storeToolArtifact` refuses the read tool's own
        // output, which is what stops a seat paging into a receipt about a
        // receipt.
        const id = spillable ? storeToolArtifact(name, content, visible, Date.now(), artifactOwner) : null;
        if (id) out += `\n${clipReceipt(id)}`;
    }
    return out;
};

export const rejectedResult = (call: DeskToolCall, reason: string): DeskToolResult => ({
    toolCallId: call.id,
    name: call.name,
    ok: false,
    content: reason,
});

/** A goal's list argument may arrive as an array or a JSON string (the tool
 *  schema asks for a string); anything else is a malformed call, not an empty
 *  list. */
export const beforeCommitHoldFor = async (
    call: DeskToolCall,
    ranThisTurn: ReadonlySet<string>,
): Promise<DeskToolResult | null> => {
    try {
        const { beforeCommitRequirements } = await import('../../trade/triggerService');
        const missing = beforeCommitRequirements().filter(r => !ranThisTurn.has(r.tool));
        if (missing.length === 0) return null;
        return {
            toolCallId: call.id,
            name: call.name,
            ok: false,
            content: `HELD — ${call.name} was NOT executed. The trader's standing rule${missing.length > 1 ? 's' : ''}: ${missing.map(r => `before any signal run ${r.tool} ("${r.instruction}", ${r.id})`).join('; ')}. Run ${missing.map(r => r.tool).join(' and ')} now, then call ${call.name} again.`,
        };
    } catch {
        return null;
    }
};

export { RECALL_HOLD_MIN_CASES } from '../../learning/caseBook';

/** The recall hold (see the call site in the round loop). Returns the held
 *  result, or null to let the call run. Never throws: a failed read lets the
 *  call through — recall is context, not a gate on the trader's desk. */
export const recallHoldFor = async (
    call: DeskToolCall,
    defaultSymbol: string | undefined,
    shown: Set<string>,
    getChartSnapshot: (() => { evalCandles?: { close: number }[] } | null) | undefined,
    viewedSkills: readonly string[],
): Promise<DeskToolResult | null> => {
    try {
        const args = (call.arguments ?? {}) as Record<string, unknown>;
        const rawDir = String(args.direction ?? '').toLowerCase();
        if (rawDir !== 'long' && rawDir !== 'short') return null;
        const symbol = String((call.name === 'emit_signal' ? args.coin : args.symbol) || defaultSymbol || '');
        if (!symbol) return null;
        const cb = await import('../../learning/caseBook');
        const key = `${cb.coinOf(symbol)}:${rawDir}`;
        if (shown.has(key)) return null;
        shown.add(key);
        let regime: ReturnType<typeof cb.normaliseRegime>;
        try {
            const sameCoin = !defaultSymbol || cb.coinOf(defaultSymbol) === cb.coinOf(symbol);
            const closes = sameCoin ? (getChartSnapshot?.()?.evalCandles ?? []).map(c => c.close) : [];
            if (closes.length >= 30) regime = cb.normaliseRegime((await import('../../trade/regime')).trendBias(closes));
        } catch { regime = undefined; }
        const { classifyUtcSession } = await import('../../learning/executionAutopsyCore');
        const playbook = typeof args.skillSlug === 'string' ? args.skillSlug
            : typeof args.skill_slug === 'string' ? args.skill_slug
                : viewedSkills[viewedSkills.length - 1];
        const query = {
            coin: symbol,
            dir: rawDir as 'long' | 'short',
            situation: { regime, session: classifyUtcSession(Date.now()), ...(playbook ? { playbook } : {}) },
        };
        const summary = cb.similarCases(await cb.readAllCases(), query);
        const { adoptedRulesFor, deskRuleLine } = await import('../../learning/deskRules');
        const rules = adoptedRulesFor({ dir: query.dir, situation: query.situation });
        // A matched adopted rule is the trader's own decision and holds at any
        // bucket size. A raw similar-case hold needs evidence: the floor AND a
        // record that separates from the base rate (caseBook › recallHoldPasses).
        if (rules.length === 0 && !cb.recallHoldPasses(summary)) return null;
        return {
            toolCallId: call.id,
            name: call.name,
            ok: true,
            content: [
                cb.recallHoldHead(call.name),
                summary.n > 0 ? cb.recallBlock(query, summary) : 'No graded case matches this situation closely yet.',
                ...(rules.length > 0 ? [`Your adopted desk rule(s) cover this situation (context, not a veto):\n${rules.map(r => `- ${deskRuleLine(r)}`).join('\n')}`] : []),
                `Weigh it, then call ${call.name} again (as it was, or revised), or call decline_trade if the record says skip. Say in your reply what the record showed.`,
            ].join('\n\n'),
        };
    } catch {
        return null;
    }
};

/** The schema-on-demand tool. NOT a desk capability: it is not in
 *  DESK_TOOL_DEFINITIONS, so Settings' catalogue and the seat allow-lists do
 *  not carry it; the loop offers it itself when a turn has deferred tools. */
export const fencedToolResult = (result: DeskToolResult): string =>
    fenceUntrusted(
        `tool result: ${result.name} (${result.ok ? 'ok' : 'error'})`,
        `### TOOL RESULT: ${result.name} (${result.ok ? 'ok' : 'error'})\n${result.content}`,
        undefined,
        harnessNoteLegend(),
    );

export function formatToolResultsForModel(results: DeskToolResult[]): string {
    return results.map(r => fencedToolResult(r)).join('\n\n');
}



