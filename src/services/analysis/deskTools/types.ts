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

export interface DeskToolDefinition {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: {
            type: 'object';
            properties: Record<string, unknown>;
            required?: string[];
            additionalProperties?: boolean;
        };
    };
}

export interface DeskToolCall {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
}

export interface DeskToolResult {
    toolCallId: string;
    name: string;
    ok: boolean;
    content: string;
    skillIndexVersion?: string;
    skillRead?: { slug: string; version: string };
    /** Resolved coin for market-data tools — the transcript names it when a
     *  call targeted a symbol OTHER than the chart's. */
    symbol?: string;
    /** A captured chart image (`inspect_chart_image`): appended to the
     *  follow-up turn as a real image part so a vision-capable seat can look
     *  at the canvas, not only at the text digests. */
    imagePart?: { type: 'image_url'; image_url: { url: string } };
}

/** One tool call's REAL output, handed to `onToolPayload` so the transcript can
 *  expand a one-line row onto the bytes behind it instead of only the digest
 *  the seat saw.
 *
 *  `text` is empty for a CLIPPED result on purpose: those bytes live under
 *  `artifact`'s id in `toolArtifactStore`, and copying them here would store a
 *  400,000-char payload twice. The renderer pages them with `readToolArtifact`. */
export interface ToolPayload {
    /** The call's own id — the ONLY safe join key. `results` is assembled as
     *  `[...replays, ...extra, ...forged, ...core]`, so its order does NOT match
     *  the `calling…` lines the transcript rendered. Pairing by index silently
     *  attaches the wrong payload to a row. */
    toolCallId: string;
    /** Raw tool name (`get_order_book`) — the label is derived at render time. */
    name: string;
    /** The one-line digest this row shows collapsed. */
    label: string;
    ok: boolean;
    /** Artifact id when this result was clipped and paged, else null. */
    artifact: string | null;
    /** Chars the seat was shown vs chars the result had, when clipped. */
    kept?: number;
    total?: number;
    /** The full unclipped output. Empty when the result was clipped. */
    text: string;
}

/** Rounds a seat may spend calling tools. This is a HANG GUARD, not a ration:
 *  the loop already exits the moment the model stops emitting tool calls, so
 *  the only thing this bounds is a seat that never stops. It is not 3 — at 3 a
 *  seat that looked at the chart, then wanted a second frame to compare
 *  against, was cut off mid-investigation, which is the opposite of what the
 *  tools are for. Upper bound on what one seat's context absorbs is
 *  `rounds × the per-tool budgets below`, so a much larger number trades
 *  investigation for a bloated prompt — the failure mode this app already has
 *  too many of. */
export interface ToolCallOutcome {
    name: string;
    args: string;
    ok: boolean;
    refused: boolean;
    /** The loop round that produced the outcome. Two identical failures in one
     *  round are not a retry — the model never saw the first result. */
    round?: number;
    /** A transient DATA_UNAVAILABLE receipt is a retryable lookup miss, not a
     *  structural refusal; it must not trip the permanent stall exit. */
    dataUnavailable?: boolean;
}

export interface CompactedOutbound {
    messages: ChatMessage[];
    maxTokens: number;
    /** The window and what the compacted request costs, so a skill restoration
     *  can be sized against the room that is actually left. */
    windowTokens: number;
    ceilingTokens: number;
    afterTokens: number;
    /** Stage-1 microcompaction savings for THIS round (see contextCompact). */
    microCompactChars: number;
}

export interface DeskToolContext {
    defaultSymbol?: string | null;
    skillReview?: SkillWriteReview;
    /** The conversation this turn belongs to — the value \`\${SESSION_ID}\`
     *  substitutes inside skill bodies. Absent (older callers, probes) reads
     *  as a stable per-boot id rather than an empty promise. */
    sessionId?: string | null;
    signal?: AbortSignal;
    /** Fires ONCE per call that outlives SLOW_CALL_NOTICE_MS, so a lookup that
     *  takes ten seconds says so on the row instead of looking hung (Phase 4:
     *  progress for anything over ~2s). The loop supplies it; a context without
     *  one is silent exactly as before. */
    onSlowCall?: (label: string) => void;
    /** Fires immediately as each individual call inside `executeDeskTools`
     *  resolves, before the remaining calls in `Promise.all` settle. */
    onResult?: (result: DeskToolResult) => void;
    trades?: LoggedTrade[];
    chartInterval?: string;
    chartLevels?: { label: string; price: number }[];
    /** Shapes the USER drew on the chart (services/trade/chartDrawings) —
     *  reported by get_chart_view so the model sees the user's annotations. */
    chartDrawings?: ChartDrawing[];
    /** The chart's live websocket mark (markPrice@1s) at call time — stamped
     *  onto get_market_packet so its snapshot price can't read as a fresh
     *  move. */
    liveMarkPrice?: number | null;
    /** The chart's forming candle (kline websocket, live) at call time —
     *  stamped onto get_market_packet so its snapshot candle rows can't
     *  contradict the painted chart. */
    formingCandle?: FormingCandle | null;
    /** Call-time readers for the same two facts. The static fields above are
     *  frozen when a SEAT TURN starts, so on a three-round turn the third round
     *  still stamps the price from before the first answer — which is exactly
     *  a "live" claim going stale inside one message. A surface that can read
     *  the feed on demand passes these; the rest keep the frozen value. */
    getLiveMarkPrice?: () => number | null;
    getFormingCandle?: () => FormingCandle | null;
    /** Live canvas snapshot reader for `get_chart_view` revision short-circuit
     *  and scale-aware evaluated drawing projection. */
    getChartSnapshot?: () => ChartSnapshot | null;
    /** The seat's tool allow-list (chat-panel TRADE_TOOLS, bot presets…).
     *  When non-empty it is enforced
     *  HERE, in the executor — not just in what gets OFFERED: on
     *  text-protocol transports (chat_completions-responses without native
     *  tools) the model can emit a tag for ANY tool, and only the executor
     *  sees every call regardless of transport. An off-list name is refused.
     *  Absent/empty = NOTHING (fail-closed); 'all' = every tool; a list = that
     *  list. See intersectGoalPolicy, the one polarity home. */
    allowedTools?: SeatToolGrant;
    /** This turn's artifact scope. Stored payloads are readable only by the
     *  turn that produced them, and clearing this turn cannot delete another
     *  turn's live payloads. */
    artifactOwner?: string;
    /** The Settings memory switch for THIS turn. False means the memory tools
     *  refuse (no read, no write) and the pre-read hint pass does not run.
     *  Undefined preserves legacy callers that never had a memory flag. */
    memoryEnabled?: boolean;
    /** The Hybrid Intelligence flag for THIS turn (App state, not a harness
     *  setting). A setting proposal uses it as its stamped "before" value;
     *  absent callers fall back to OFF. Never mutated by a tool. */
    hybridIntelligenceEnabled?: boolean;
    /** The trader's latest message, when the caller has it. `forget` is only
     *  allowed when that message asks to forget/delete/remove something. */
    lastUserMessage?: string;
    /** True when an EARLIER round of this turn returned text this app did not
     *  write: a web search, or an HTTPS recipe the model forged. `remember`
     *  reads it: a fact whose vocabulary is not in the trader's own message,
     *  on a turn that just read a page, is the injection path the prompt alone
     *  cannot close. Set by the turn loop, never by a caller. */
    untrustedSeen?: boolean;
    /** The provider/model serving THIS turn, for the provenance a written
     *  record carries (the signal ledger). This is the REQUESTED model; a
     *  provider-side substitution is not visible here, so a record without
     *  this reads 'unknown' rather than guessing. */
    modelName?: string;
    providerId?: string;
    /** Attribution stamp (Enhancement 5): the task-context slice recipe the
     *  caller composed for this turn. `emit_signal` stamps it onto the
     *  ledger row so hit-rate-vs-base-rate can be measured PER RECIPE. */
    memoryRecipe?: SignalMemoryRecipe;
    /** The skills the turn actually READ (skill_view), in read order.
     *  `emit_signal` stamps the first onto the ledger row so calibration can
     *  ask "does the anchored procedure improve hit rate?". */
    skillSlugsRead?: string[];
    /** True when read-only Plan Mode is active — blocks execution and write tools. */
    planMode?: boolean;
}

export interface DeskToolLoopResult {
    messages: import('../../providers/GenericProviderService').ChatMessage[];
    finalText: string;
    reasoning: string;
    usedTools: string[];
    /** True when the trader steered mid-turn: the loop injected their message
     *  and skipped the remaining batch calls with synthetic results. */
    steered?: boolean;
    /** Stage-1 microcompaction savings across every round of this turn
     *  (chars stubbed from stale bulky tool outputs). */
    microCompactChars?: number;
    /** True when the final text REPLACES already-streamed markup: the last
     *  round painted a malformed tool-call attempt live, the budget ran out
     *  before it could self-heal, and the loop wiped the bubble via
     *  onStreamReset. Streaming callers must yield finalText (the cleaned
     *  reply) instead of keeping the painted raw text. */
    repaintFinal?: boolean;
    /** True when the loop ran out of rounds right after EXECUTING tools —
     *  the model never got a word in after the results, so the caller owes
     *  one more (streamed) turn. False when the last round answered with
     *  no tool calls (that answer IS the reply — do not re-ask). */
    endedWithToolCalls: boolean;
    /** True when the loop hit the token ceiling mid-turn AND recovered — a
     *  thinking-cut re-ask or a partial-text continuation came back clean and
     *  whole. The caller then suppresses the "PROVIDER STOPPED EARLY" notice:
     *  the tally counts the truncated call, but the answer the trader is
     *  reading is not cut off, and a warning about a wound that was treated
     *  is noise, not honesty. */
    recoveredFromTruncation?: boolean;
    /** Skill bodies the seat read this turn, so the caller's continuation can
     *  restore any compaction removes from its own request. */
    loadedSkills?: ReadonlyMap<string, string>;
}
export interface StreamWithDeskToolsOptions extends ChatRequestOptions {
    defaultSymbol?: string | null;
    /** The turn's session/conversation id. Flows to the executor so the
     *  ephemeral update_plan pill keys on the SAME id the UI subscribes to. */
    sessionId?: string | null;
    /** Trade-chart context forwarded to get_chart_view (the model sees what
     *  the user sees: the panel's interval, drawn verdict levels, order book
     *  state and the user's OWN chart drawings). */
    chartInterval?: string;
    chartLevels?: { label: string; price: number }[];
    chartDrawings?: ChartDrawing[];
    /** Chart's live websocket mark at call time — stamps get_market_packet. */
    liveMarkPrice?: number | null;
    /** Chart's forming candle (kline websocket) at call time — same stamp. */
    formingCandle?: FormingCandle | null;
    /** Call-time readers so a multi-round turn stops stamping one frozen "now". */
    getLiveMarkPrice?: () => number | null;
    getFormingCandle?: () => FormingCandle | null;
    getChartSnapshot?: () => ChartSnapshot | null;
    /** Override harness setting. Default: follow Settings → Desk Tools. */
    enabled?: boolean;
    /** The Settings memory switch for this turn. False disables the pre-read
     *  hint pass and makes the memory tools refuse in the executor. */
    memoryEnabled?: boolean;
    /** The trader's latest message, for the forget guard. */
    lastUserMessage?: string;
    /** The focused goal's declared tool policy. The effective allow-list is
     *  the intersection with the seat's own list, so a goal can only narrow —
     *  never widen — what the seat may call. */
    goalAllowedTools?: string[];
    /** Final-turn nudge after tools ran. */
    afterToolsNudge?: string;
    /** Live tool-call visibility (Floor chips) — fires before and after each
     *  tool round with a short human-readable line. */
    onToolEvent?: (line: string) => void;
    /** A transient progress line; keep it out of the settled trail. */
    onToolProgress?: (line: string) => void;
    /** Same contract as the loop options: the model's tool NAME per call. */
    onToolCall?: (name: string) => void;
    /** Fires when an individual tool call starts executing. */
    onToolStart?: (call: DeskToolCall) => void;
    /** Fires when an individual tool call resolves. */
    onToolEnd?: (result: DeskToolResult) => void;
    /** Fires per streamed visible answer token. */
    onToken?: (delta: string) => void;
    /** Fires once when the loop settles, with the turn-level facts a
     *  streaming generator cannot return (its yield type is text). The caller
     *  reads `recoveredFromTruncation` to know a ceiling-hit was REPAIRED —
     *  the "PROVIDER STOPPED EARLY" notice must not fire over a whole answer. */
    onLoopMeta?: (meta: { recoveredFromTruncation: boolean; steered?: boolean; microCompactChars?: number }) => void;
    /** See the main options interface — same contract, so a payload can be
     *  persisted from the streaming loop too. */
    onToolPayload?: (payload: ToolPayload) => void;
    /** Mid-turn steering (pi-style): polled at each round boundary. The CALLER
     *  owns the queue handle (it knows the session); returning a non-empty
     *  string interrupts the remaining calls in the batch with synthetic
     *  pair-valid results and injects the text as the next user message. */
    takeSteering?: () => string | null;
    /** Fired the moment a steering message is consumed, so the caller can
     *  paint the trader's row while the reply keeps streaming. */
    onSteered?: (text: string) => void;
    /** Attribution stamp (Enhancement 5): the task-context slice recipe the
     *  caller composed for this turn, stamped onto emitted signals. */
    memoryRecipe?: SignalMemoryRecipe;
    allowedTools?: SeatToolGrant;
    /** Closed-trade log for the `recall` notebook tool. */
    trades?: LoggedTrade[];
    /** fires once per proposal/custom tool result (forge_tool,
     *  amend_memory, custom_*) so the caller can persist ToolAction rows.
     *  Actions arrive with `speaker: ''` — stamp the seat name in the
     *  wrapper (streamChatWithDeskTools knows mailboxSeat / speaker). */
    onToolAction?: (action: ToolAction) => void;
    /** Panel-owned chart tools (draw_on_chart, mark_trade_levels,
     *  clear_chart_drawings). When provided, those definitions are offered
     *  to the model and its calls are dispatched here — the Chart AI panel
     *  routes them onto the live canvas. Return null to fall through. */
    executePanelTool?: (call: DeskToolCall) => Promise<DeskToolResult | null>;
    /** The live chart's PNG capture (candles + committed drawings). When wired
     *  AND the active model is vision-capable, `inspect_chart_image` is
     *  offered; otherwise the tool stays out of the wire entirely. */
    captureChartPng?: () => string | null;
    /** Debate mailbox: when present, the seat can send_message /
     *  read_message to other seats. The loop injects an inbox notice and
     *  reports deliveries back through `onMailSent`. */
    mailbox?: PanelMailbox;
    /** Display name of the seat whose turn this is (mailbox addressing). */
    mailboxSeat?: string;
    /** Current debate round (stamped on sent messages). */
    mailboxRound?: number;
    /** Fires once per successfully delivered message (for DM visibility lines). */
    onMailSent?: (info: { from: string; to: string; text: string; round: number }) => void;
    /** When true, round 0 forces one real tool lookup before
     *  the seat may speak — used for debates WITHOUT live hybrid market data
     *  so seats ground themselves in fresh data instead of arguing from zero. */
    requireFirstToolRound?: boolean;
    /** A malformed tool-call attempt was bounced back for self-healing — the
     *  streamed-so-far text was NOT the answer. Streaming callers (Chart AI
     *  panel) clear their accumulator so the corrected turn paints alone. */
    onStreamReset?: () => void;
    /** True when read-only Plan Mode is active — blocks execution and write tools. */
    planMode?: boolean;
    /** Skills deterministically pre-opened for this turn (e.g. via `/<skill-slug>`). */
    initialViewedSkills?: Array<{ slug: string; body: string; version?: string }>;
    /** Stable per-turn idempotency key shared across echo/transport retries. */
    turnIntentKey?: string;
}

/** The streaming send a loop round may use: text deltas stream out while the
 *  full turn contract comes back at end-of-stream. */
export type DeskStreamTurn = (
    config: import('../../../types/provider').ProviderConfig,
    messages: import('../../providers/GenericProviderService').ChatMessage[],
    options?: import('../../providers/GenericProviderService').ChatRequestOptions,
) => AsyncGenerator<string, void, unknown>;
