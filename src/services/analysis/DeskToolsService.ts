import { DeskStreamTurn, DeskToolCall, DeskToolDefinition, DeskToolLoopResult, DeskToolResult, StreamWithDeskToolsOptions, ToolPayload } from './deskTools/types';
import { skillReviewFromTranscript } from './deskTools/handlers/memorySkillHandlers';
import { DESK_TOOL_DEFINITIONS, LOAD_TOOLS_DEFINITION, SILENT_LEGACY_TOOL_ALIASES, buildDeskToolCatalogue, initialChartActionNamesFor, initialDeskToolNamesFor, loadableDeskToolNamesFor, turnOneMcpToolNamesFor, withQuantEngineSetting } from './deskTools/definitions';
import { resolveEffectivePromptProfile } from '../../constants/prompts/tradingKernel';
import { DESK_ROUND_MAX_TOKENS, DESK_TURN_BUDGET_MS, DESK_TURN_WRAPUP_AT, MAX_DESK_TOOL_ROUNDS, ToolCallOutcome, appendTurnNotice, compactOutbound, detectConsecutiveToolFailures, detectStalledLoop, withinToolDeadline } from './deskTools/turnBudget';
import { beforeCommitHoldFor, fencedToolResult, formatToolResultsForModel, recallHoldFor, rejectedResult, seatAllows, seatAllowsMcp, seatIsRestricted } from './deskTools/guards';
import { executeDeskTool, executeDeskTools, runStreamingTurn, withDeskToolsSystemPrompt } from './deskTools/executor';
import {
    TERMINAL_DECISION_TOOLS,
    buildInvalidJsonToolResult,
    buildLastStepToolRejection,
    classifyStepRecovery,
    filterToolsForLastStep,
    invalidToolCallRawJson,
} from './deskTools/stepRecoveryCore';
import { looksTruncatedToolCall, malformedToolCallReason, parseTextToolCalls, stripTextToolCalls } from './deskTools/parsers';
import { TOOL_CACHE_TTL_MS, chartCacheScope, clearDeskToolCache, inFlightPrewarm, isRepeatGatedTool, prewarmKey, repeatCallNotice, toolCacheKey } from './deskTools/toolCache';
import { digestToolResult, isActionableToolResult, toolActionFromResult } from './deskTools/digest';
/** * Desk tools — live lookups analysts can call before writing the trade brief. * Uses existing market services + a keyless web search (DuckDuckGo). * Confirmed ToolForge tools (model-authored HTTP recipes, services/tools/ * toolForge) merge into the same loop via their own hardened executor. */ import { hasNativeTools, type ProviderConfig } from '../../types/provider';
import { getHarnessSettings } from '../../utils/harnessSettings';
import { CACHEABLE_TOOLS, isBlockedInPlanMode, toolLabel, UNTRUSTED_RESULT_TOOLS } from '../../utils/toolKinds';
import { dataUnavailable, findArtifactIdIn, findClipIn, harnessTurn, isDataUnavailable } from '../../utils/harnessMarks';
import { buildMemoryHints } from '../../utils/memoryHints';
import { extractTraderQuestion, TRADER_QUESTION_MARKER } from '../trade/tradeChatContext';
import { executeForgedTool, confirmedForgedToolDefinitions } from '../tools/toolForge';
import type { ChatMessage } from '../providers/GenericProviderService';
import { sendChatTurn, streamChatRequest } from '../providers/GenericProviderService';
import { carryOverSkillBodies, pruneHistoryImages } from '../providers/contextCompact';
import { stepEffortDown, type ReasoningEffort } from '../providers/reasoningControls';
import { CHART_ACTION_TOOL_DEFS, shouldOfferChartImageTool } from './deskToolShared';
import { canonicalizeArgsForHash, stampAutoRepairBudgetOnRejection } from './toolArgCoercionCore';
import { checkTurnIdempotency, recordTurnIdempotency } from './turnIdempotencyCore';
// The moved vocabulary is re-exported for the lazy consumers and the // contract suite: one definition, two addresses. export { deskToolsMandateFor, DESK_TOOLS_PROMPT, TEXT_TOOL_FALLBACK_PROMPT, resolveDefaultSymbol, isMarketReadTool } from './deskToolShared';
// The market-structure tools ride in LAZY: the cores // and their adapter stay out of the entry graph until a seat actually calls // one (O-146 — the entry chunk is over its ratchet; a static import here // grows it for every boot). Types are erased, so they may import statically. import type { ProfileAnchor } from './marketTools';
import { type FormingCandle } from '../trade/tradeChatContext';
import type { SignalMemoryRecipe } from '../../types/signal';
import { clearToolArtifacts } from './toolArtifactStore';
import type { LoggedTrade } from '../../types';
import type { ToolAction } from '../../types/message';
import type { ChartDrawing } from '../trade/chartDrawings';
import { clearTurnPlan } from '../trade/turnPlan';
import type { ChartSnapshot } from '../../components/trade/chart/chartTypes';
import { PANEL_MAIL_TOOLS } from './PanelMailbox';
import { intersectGoalPolicy, type SeatToolGrant } from '../../utils/toolKinds';
import { recordUsage, sameCommitArgs } from '../learning/featureUsage';
import { usableSkillRows, skillIndexRows } from '../learning/skills/skillIndex';

// ── The public surface, re-exported from its new homes ─────────────────────
export { DATA_UNAVAILABLE_PREFIX, isDataUnavailable } from '../../utils/harnessMarks';
export { deskToolsMandateFor, DESK_TOOLS_PROMPT, TEXT_TOOL_FALLBACK_PROMPT, resolveDefaultSymbol, isMarketReadTool, CHART_ACTION_TOOL_DEFS } from './deskToolShared';
export { toolActionFromResult, digestToolResult, TOOL_LABELS, toolLabel } from './deskTools/digest';
export type { DeskToolDefinition, DeskToolCall, DeskToolResult, ToolPayload, ToolCallOutcome, DeskToolContext, DeskToolLoopResult, StreamWithDeskToolsOptions } from './deskTools/types';
export { MAX_DESK_TOOL_ROUNDS, DESK_TURN_BUDGET_MS, DESK_TURN_WRAPUP_AT, DESK_TOOL_TIMEOUT_MS, DESK_ROUND_MAX_TOKENS, withinToolDeadline, detectStalledLoop, detectConsecutiveToolFailures } from './deskTools/turnBudget';
export { TOOL_CACHE_TTL_MS, READ_PAGE_CHARS, klineBackedCacheTtlMs, isRepeatGatedTool, clearDeskToolCache } from './deskTools/toolCache';
export { MAX_TOOL_CONTENT_CHARS, spillReceiptAllowed, seatIsRestricted, seatAllows, seatAllowsMcp, budgetToolContent, beforeCommitHoldFor, RECALL_HOLD_MIN_CASES, recallHoldFor, fencedToolResult, formatToolResultsForModel } from './deskTools/guards';
export { DESK_TOOL_DEFINITIONS, SILENT_LEGACY_TOOL_ALIASES, INITIAL_CHART_ACTION_NAMES, INITIAL_DESK_TOOL_NAMES, COMPACT_LOCAL_INITIAL_DESK_TOOL_NAMES, COMPACT_LOCAL_INITIAL_CHART_ACTION_NAMES, COMPACT_LOCAL_TURN1_MCP_TOOL_SLUGS, QUANT_ENGINE_MCP_TOOL_SLUGS, isQuantEngineMcpTool, withQuantEngineSetting, initialDeskToolNamesFor, initialChartActionNamesFor, turnOneMcpToolNamesFor, LOAD_TOOLS_DEFINITION, loadableDeskToolNamesFor, buildDeskToolCatalogue, toAnthropicTools } from './deskTools/definitions';
export { safeResultUrl, PRICE_SNAPSHOT_INTERVALS, type PriceSnapshotInterval, normalizePriceSnapshotInterval, runAllTimeframes } from './deskTools/handlers/marketHandlers';
export { skillReviewFromTranscript } from './deskTools/handlers/memorySkillHandlers';
export { executeDeskTool, executeDeskTools, withDeskToolsSystemPrompt } from './deskTools/executor';
export { parseOpenAIToolCalls, parseTextToolCalls, stripTextToolCalls, malformedToolCallReason, looksTruncatedToolCall } from './deskTools/parsers';

export async function runDeskToolLoop(params: {
    config: import('../../types/provider').ProviderConfig;
    messages: import('../providers/GenericProviderService').ChatMessage[];
    sendTurn: (
        config: import('../../types/provider').ProviderConfig,
        messages: import('../providers/GenericProviderService').ChatMessage[],
        options?: import('../providers/GenericProviderService').ChatRequestOptions,
    ) => Promise<import('../providers/GenericProviderService').ChatTurnResult>;
    /** OPTIONAL streaming turn — when provided, EVERY loop round runs through
     *  it: text deltas stream to `onTextDelta` as they land (live rendering
     *  in the chat) and native tool calls come back via the stream's
     *  onStreamToolCalls callback, so a tool-using answer no longer waits
     *  for the whole loop to finish before the first word shows. */
    streamTurn?: DeskStreamTurn;
    /** Receives streamed text deltas from `streamTurn` rounds. */
    onTextDelta?: (delta: string) => void;
    /** Receives streamed visible answer tokens from `streamTurn` rounds. */
    onToken?: (delta: string) => void;
    /** A self-heal bounce is about to discard the streamed-so-far text (it
     *  was a malformed tool-call attempt, not the answer). Streaming callers
     *  clear their accumulator so the corrected turn paints alone. */
    onStreamReset?: () => void;
    options?: import('../providers/GenericProviderService').ChatRequestOptions;
    defaultSymbol?: string | null;
    /** Trade-chart context so get_chart_view can report what the USER sees. */
    chartInterval?: string;
    chartLevels?: { label: string; price: number }[];
    /** The user's drawings on the live chart (get_chart_view). */
    chartDrawings?: ChartDrawing[];
    /** Chart's live websocket mark (stamps get_market_packet). */
    liveMarkPrice?: number | null;
    /** Chart's forming candle (stamps get_market_packet). */
    formingCandle?: FormingCandle | null;
    /** Call-time readers so a multi-round turn stops stamping one frozen "now". */
    getLiveMarkPrice?: () => number | null;
    getFormingCandle?: () => FormingCandle | null;
    getChartSnapshot?: () => ChartSnapshot | null;
    onToolEvent?: (line: string) => void;
    /** A transient progress line for a slow call; never part of the trail. */
    onToolProgress?: (line: string) => void;
    /** The model's tool NAME, once per executed call, before it runs. The line
     *  callback above carries human labels, so a caller that must know WHICH
     *  tool ran (was the tape read, or only a plan presented?) reads this. */
    onToolCall?: (name: string) => void;
    /** Fires the moment an individual tool call begins executing. */
    onToolStart?: (call: DeskToolCall) => void;
    /** Fires the moment an individual tool call resolves. */
    onToolEnd?: (result: DeskToolResult) => void;
    /** This turn's artifact scope; see `DeskToolContext.artifactOwner`. */
    artifactOwner?: string;
    /** Fires once per RESULT that carries a payload, so the caller can persist
     *  the real tool output behind the one-line digest the seat saw.
     *
     *  Deliberately separate from `onToolEvent`: that callback also carries
     *  `calling…`, `already fetched this turn` and the repeated-call guard line,
     *  none of which have a payload, and the streaming-loop tests bind its
     *  one-argument shape. A payload is only emitted here, so a caller that
     *  persists cannot accidentally store a line that has no bytes. */
    onToolPayload?: (payload: ToolPayload) => void;
    nativeTools?: boolean;
    allowedTools?: SeatToolGrant;
    /** The turn's session/conversation id. Threaded into the EXECUTOR so a
     *  turn-scoped `update_plan` is stored under the SAME key the pill
     *  subscribes to — without it the plan lands under 'default' and the
     *  affordance is dead on both seats. */
    sessionId?: string | null;
    /** The Settings memory switch; see `DeskToolContext.memoryEnabled`. */
    memoryEnabled?: boolean;
    /** See `DeskToolContext.lastUserMessage` (the forget guard). */
    lastUserMessage?: string;
    /** Mid-turn steering: polled by the loop at each round boundary (the
     *  caller owns the session queue). */
    takeSteering?: () => string | null;
    onSteered?: (text: string) => void;
    trades?: LoggedTrade[];
    /** Attribution stamp (Enhancement 5): the task-context slice recipe the
     *  caller composed for this turn — executeDeskTools stamps it onto
     *  emitted signals. */
    memoryRecipe?: SignalMemoryRecipe;
    /** Additional tool definitions merged into the desk set (e.g. debate mail). */
    extraToolDefs?: DeskToolDefinition[];
    /** Enabled outbound-MCP schemas. They are deferred: never Turn-1 tools. */
    mcpToolDefs?: DeskToolDefinition[];
    /** Dispatch for extra tools. Return null to fall through to executeDeskTools. */
    executeExtraTool?: (call: DeskToolCall) => Promise<DeskToolResult | null>;
    /** Deterministic instruction appended to the system prompt before turn 1
     *  (e.g. "you have unread direct messages — call read_message first"). */
    appendSystemNotice?: string;
    /** Round 0 forces `toolChoice:'required'` so the seat MUST
     *  ground itself with at least one real lookup before arguing — used by
     *  debates running WITHOUT live hybrid market data. */
    requireFirstToolRound?: boolean;
    /** fires once per proposal/custom tool result so the caller can
     *  persist model side-effects (ToolAction rows) on the message. The
     *  action carries `speaker: ''` — the CALLER stamps the seat name
     *  (only the moderator path can default it here). */
    onToolAction?: (action: ToolAction) => void;
    /** Speaker label stamped on emitted ToolActions when the caller does
     *  not override (moderator path). Empty default — callers stamp. */
    speaker?: string;
    /** True when read-only Plan Mode is active — strips blocked tools & enforces hard dispatch lock. */
    planMode?: boolean;
    /** Skills deterministically pre-opened for this turn (e.g. via `/<skill-slug>`). */
    initialViewedSkills?: Array<{ slug: string; body: string; version?: string }>;
    /** Stable per-turn idempotency key shared across echo/transport retries. */
    turnIntentKey?: string;
}): Promise<DeskToolLoopResult> {
    const {
        config,
        sendTurn,
        streamTurn,
        onTextDelta,
        onToken,
        onStreamReset,
        options,
        defaultSymbol,
        sessionId,
        chartInterval,
        chartLevels,
        chartDrawings,
        liveMarkPrice,
        formingCandle,
        getLiveMarkPrice,
        getFormingCandle,
        getChartSnapshot,
        onToolEvent,
        onToolProgress,
        onToolCall,
        onToolStart,
        onToolEnd,
        artifactOwner = '',
        onToolPayload,
        onToolAction,
        speaker = '',
        nativeTools = hasNativeTools(config.apiFormat),
        allowedTools,
        memoryEnabled,
        lastUserMessage,
        trades,
        memoryRecipe,
        extraToolDefs = [],
        mcpToolDefs = [],
        executeExtraTool,
        appendSystemNotice,
        takeSteering,
        onSteered,
        requireFirstToolRound = false,
        planMode = false,
        initialViewedSkills = [],
        turnIntentKey: turnIntentKeyParam,
    } = params;
    const turnIntentKey = turnIntentKeyParam || `desk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const MAX_SEMANTIC_AUTO_REPAIRS = 1;
    let semanticAutoRepairsUsed = 0;
    let consecutiveReadOnlyRounds = 0;
    let readOnlyConvergeSent = false;
    const DECISION_OR_WRITE_TOOLS = new Set([
        'present_trade', 'decline_trade', 'paper_order', 'draw_on_chart',
        'mark_trade_levels', 'draw_tool_levels', 'watch_price', 'wake_me',
        'memory', 'memory_add', 'memory_update', 'skill_manage', 'skill_write', 'emit_signal',
    ]);
    const repairBudgetApplied = new WeakSet<DeskToolResult>();
    const applyRepairBudget = (r: DeskToolResult): DeskToolResult => {
        if (r.ok || repairBudgetApplied.has(r)) return r;
        repairBudgetApplied.add(r);
        const remaining = Math.max(0, MAX_SEMANTIC_AUTO_REPAIRS - semanticAutoRepairsUsed);
        const stamped = stampAutoRepairBudgetOnRejection(r.content, remaining);
        if (!stamped.isTypedRepair) return r;
        semanticAutoRepairsUsed += 1;
        r.content = stamped.content;
        return r;
    };
    let steeredThisTurn = false;
    let microCompactCharsTotal = 0;
    const messages = [...params.messages];
    // The inbox notice lands AFTER the desk-tools block inside the system
    // message — the last thing the seat reads before its turn.
    if (appendSystemNotice?.trim()) {
        const needle = appendSystemNotice.trim();
        const sysIdx = messages.findIndex(m => m.role === 'system');
        if (sysIdx >= 0) {
            const prev = messages[sysIdx].content;
            const prevText = typeof prev === 'string' ? prev : '';
            if (!prevText.includes(needle)) {
                messages[sysIdx] = { ...messages[sysIdx], content: `${prevText}\n\n${needle}` };
            }
        } else {
            messages.unshift({ role: 'system', content: needle });
        }
    }
    const usedTools: string[] = [];
    /** Did an EARLIER round of this turn return text this app did not write —
     *  a web result, or a forged HTTPS tool's output? Read by `remember`'s
     *  provenance gate. A call in the SAME round cannot set it before a
     *  concurrent `remember` runs: the guarantee is "the page was read, then
     *  the fact was saved", which is the shape of every injection that worked.
     *  A model that reads and saves in one round is still refused on its NEXT
     *  attempt, and its first save has to clear the trader's-own-words test. */
    let untrustedSeen = false;
    /** Tool calls this turn has already been answered, keyed by the SAME
     *  canonical key the result cache uses (name + sorted args, scoped to the
     *  chart). Reusing `toolCacheKey` rather than inventing a second one is what
     *  keeps the two from disagreeing about what "the same call" means. Stamped
     *  with when it was answered, because the promise the notice makes is the
     *  cache's promise and that one expires. */
    const answeredThisTurn = new Map<string, number>();
    /** Tool schemas loaded on demand this turn. Reset with the turn: a new
     *  question pays for the tools it actually needs, not the last one's. */
    const loadedToolNames = new Set<string>();
    /** Skill bodies the seat READ this turn, keyed by slug. A `skill_view`
     *  result is a tool payload — the first thing compaction shortens — so the
     *  loop keeps its own copy to test the outbound request against. */
    const skillBodiesThisTurn = new Map<string, string>();
    /** Ordered slugs of skills opened this turn (via `skill_view` or `/<skill-slug>`). */
    const viewedSkillSlugs: string[] = [];
    /** Coin+direction pairs whose graded record this turn already showed the
     *  seat (the recall hold below) — each is held at most once per turn. */
    const recallShown = new Set<string>();
    /** Tools that returned ok this turn — a standing before_commit rule
     *  (services/trade/triggerService) checks against it. */
    const toolsRunThisTurn = new Set<string>();
    /** Commits held this turn (by tool name) and the arguments they were held
     *  with — the re-issue is counted as same or changed (learning/featureUsage). */
    const heldThisTurn = new Map<string, { kinds: Set<'before_commit' | 'recall_hold'>; args: Record<string, unknown> }>();
    const noteHeld = (kind: 'before_commit' | 'recall_hold', call: DeskToolCall): void => {
        const prior = heldThisTurn.get(call.name);
        if (!prior?.kinds.has(kind)) recordUsage(kind === 'before_commit' ? 'before_commit.held' : 'recall_hold.held');
        heldThisTurn.set(call.name, { kinds: new Set([...(prior?.kinds ?? []), kind]), args: prior?.args ?? call.arguments });
    };
    const recordViewedSkill = (slug: string, body?: string, version?: string): void => {
        const clean = slug.trim();
        if (!clean) return;
        const idx = viewedSkillSlugs.indexOf(clean);
        if (idx >= 0) viewedSkillSlugs.splice(idx, 1);
        viewedSkillSlugs.push(clean);
        if (body !== undefined) {
            skillBodiesThisTurn.delete(clean);
            skillBodiesThisTurn.set(clean, body);
        }
        if (version) openedSkillVersions.set(clean, version);
    };
    const latestViewedSkill = (): string | undefined =>
        viewedSkillSlugs.length > 0 ? viewedSkillSlugs[viewedSkillSlugs.length - 1] : undefined;
    const seeded = skillReviewFromTranscript(messages);
    let skillIndexVersion: string | undefined = seeded.indexVersion;
    const openedSkillVersions = new Map(seeded.opened);
    for (const pre of initialViewedSkills) {
        if (pre?.slug) recordViewedSkill(pre.slug, pre.body, pre.version);
    }
    // The Turn-1 set follows the prompt profile: compact_local swaps rarely
    // needed tools for the per-setup reads (see COMPACT_LOCAL_INITIAL_DESK_TOOL_NAMES).
    const turnOneProfile = resolveEffectivePromptProfile(config);
    const turnOneDeskNames = initialDeskToolNamesFor(turnOneProfile);
    const turnOneChartNames = initialChartActionNamesFor(turnOneProfile);
    const initialDeskDefs = DESK_TOOL_DEFINITIONS.filter(
        d => turnOneDeskNames.includes(d.function.name) && (!planMode || !isBlockedInPlanMode(d.function.name)),
    );
    const mcpToolNames = mcpToolDefs.map(d => d.function.name);
    /** Connected-MCP tools promoted to Turn 1 (compact_local only; empty when
     *  no server offers them or the seat holds no MCP grant). */
    const turnOneMcpNames = seatAllowsMcp(allowedTools) ? turnOneMcpToolNamesFor(turnOneProfile, mcpToolNames) : [];
    /** Deferred names THIS seat may call. A restricted seat with a narrow list
     *  can have nothing to defer, and then no catalogue/loader is offered at
     *  all — every definition fits, and a load round would be pure cost. */
    const loadableDeskToolNames = loadableDeskToolNamesFor(nativeTools, allowedTools, planMode, mcpToolNames, [...turnOneDeskNames, ...turnOneMcpNames]);
    const canLoadTools = loadableDeskToolNames.length > 0;
    let finalText = '';
    let reasoning = '';

    // One clock for the whole turn, and the seat's own call history: the round
    // cap counts attempts, neither of these two sees a seat that is spending
    // its attempts on the same lookup over and over.
    //
    // The budget counts the HARNESS's time, not the model's. Time spent inside
    // a provider round (thinking, streaming the answer) is subtracted: at Max
    // effort a route thinks ~50s a round, so three ordinary rounds of a scan
    // crossed the wrap-up line on wall clock alone, and the seat was told to
    // stop and "name what you did not get to" after a scan that had finished —
    // which it narrated to the trader as a turn timeout. Model time is already
    // bounded by MAX_DESK_TOOL_ROUNDS and each request's own stream timeout.
    const turnStartedAt = Date.now();
    let modelMs = 0;
    const harnessElapsed = (): number => Date.now() - turnStartedAt - modelMs;
    const callHistory: string[] = [];
    const callOutcomeHistory: ToolCallOutcome[] = [];
    let wrapUpSent = false;
    /** How many times an empty round has been re-asked.
     *
     *  A round that ended with no call and no word has three shapes: its
     *  thinking ran out of room (truncated), the provider sent no stop signal,
     *  or the route put everything in the reasoning channel and stopped clean.
     *  All three are the same defect to the trader — an empty answer — so all
     *  three are re-asked.
     *
     *  Two repairs, because they are DIFFERENT tries: the first steps the tier
     *  down and doubles the room; the second removes the thinking channel
     *  ('off') and takes the tools away, so the round can only produce words.
     *  A third would be a retry of the same failure. */
    const MAX_THINKING_REPAIRS = 2;
    let thinkingRepairs = 0;
    /** The tier the NEXT round asks for, after a thinking-cut repair. */
    let repairEffort: ReasoningEffort | undefined;
    /** The output ceiling for the NEXT round, after a thinking-cut repair.
     *  Thinking and the answer share one max_tokens budget, so a round that
     *  died thinking died for lack of ROOM as much as for lack of a lower
     *  tier — the repair doubles the room as well as stepping the tier down.
     *  It must be able to EXCEED the caller's budget: a 400-token
     *  clarification cannot recover by being re-asked at 400 tokens, which is
     *  what the old Math.min clamp did. Stays for the turn, like the tier. */
    let repairMaxTokens: number | undefined;
    /** The last repair asks for the ANSWER ONLY: tools omitted, tool choice
     *  'none'. Once the room has been doubled and the tier has fallen, the
     *  only channel left to remove is the one that produced no words. */
    let forceAnswerRound = false;
    /** Set when a repair or continuation is sent; consumed at the clean
     *  return, so a recovered run can tell its caller to skip the notice. */
    let recoveryPending = false;
    /** A round that streamed WORDS and hit the token ceiling is continued once:
     *  the partial text is pushed back as the assistant's own message and the
     *  seat finishes its sentence. One, because a second continuation is a
     *  retry of the same failure — after that the answer ships with the
     *  caller's truncation notice instead. */
    let continuationSent = false;
    /** The partial text a continuation must prepend, consumed by the round
     *  immediately after it was sent. */
    let continuationPrefix = '';
    let continuationRoundIndex = -1;
    const isDeferredChartExtra = (name: string): boolean =>
        canLoadTools
        && CHART_ACTION_TOOL_DEFS.some(d => d.function.name === name)
        && !turnOneChartNames.has(name);
    const loadableExtraNames = extraToolDefs
        .map(d => d.function.name)
        .filter(name => isDeferredChartExtra(name)
            && seatAllows(allowedTools, name)
            && (!planMode || !isBlockedInPlanMode(name)));
    const allExplicitLegacyLoadables = nativeTools
        ? DESK_TOOL_DEFINITIONS
            .map(d => d.function.name)
            .filter(name => SILENT_LEGACY_TOOL_ALIASES.has(name)
                && seatAllows(allowedTools, name)
                && (!planMode || !isBlockedInPlanMode(name)))
        : [];
    const loadableAnySet = new Set([...loadableDeskToolNames, ...loadableExtraNames, ...allExplicitLegacyLoadables]);

    const isLastStep = (r: number): boolean => r === MAX_DESK_TOOL_ROUNDS - 1;
    let mediaTrimRecovered = false;
    let signatureRecovered = false;

    for (let round = 0; round < MAX_DESK_TOOL_ROUNDS; round++) {
        const forgedDefs = confirmedForgedToolDefinitions().filter(d => !planMode || !isBlockedInPlanMode(d.function.name));
        const deskDefs = canLoadTools
            ? [
                ...initialDeskDefs,
                ...DESK_TOOL_DEFINITIONS.filter(
                    d => loadedToolNames.has(d.function.name) && (!planMode || !isBlockedInPlanMode(d.function.name)),
                ),
                ...mcpToolDefs.filter(d => turnOneMcpNames.includes(d.function.name) || loadedToolNames.has(d.function.name)),
                LOAD_TOOLS_DEFINITION,
            ]
            : [
                ...DESK_TOOL_DEFINITIONS.filter(d => !planMode || !isBlockedInPlanMode(d.function.name)),
                ...(seatAllowsMcp(allowedTools)
                    ? mcpToolDefs.filter(d => !planMode || !isBlockedInPlanMode(d.function.name))
                    : []),
            ];
        const activeExtraDefs = canLoadTools
            ? extraToolDefs.filter(
                d => !isDeferredChartExtra(d.function.name) || loadedToolNames.has(d.function.name),
            )
            : extraToolDefs;
        const allDefs = forgedDefs.length > 0
            ? (activeExtraDefs.length > 0 ? [...deskDefs, ...forgedDefs, ...activeExtraDefs] : [...deskDefs, ...forgedDefs])
            : (activeExtraDefs.length > 0 ? [...deskDefs, ...activeExtraDefs] : deskDefs);
        const effectiveTools = nativeTools
            // `load_tools` is the one name the seat's allow-list must not filter
            // out: it is the mechanism by which the rest of the list arrives.
            // MCP names are dynamic and granted by the trader's server config.
            ? allDefs.filter(d => (d.function.name === 'load_tools'
                || (d.function.name.startsWith('mcp__') && seatAllowsMcp(allowedTools))
                || seatAllows(allowedTools, d.function.name))
                && (!planMode || !isBlockedInPlanMode(d.function.name)))
            : undefined;
        // A stop click must end the loop BETWEEN rounds — never fire one
        // more request on an already-dead signal.
        if (options?.signal?.aborted) {
            const abort = new Error('The turn was stopped.');
            abort.name = 'AbortError';
            throw abort;
        }
        const lastStep = isLastStep(round);
        const offeredTools = forceAnswerRound
            ? undefined
            : lastStep
                ? filterToolsForLastStep(effectiveTools)
                : effectiveTools;
        const prewarmedKeys = new Set<string>();
        const roundOptions: import('../providers/GenericProviderService').ChatRequestOptions = {
            ...options,
            // Mid-stream speculative pre-warm for pure read-only cacheable tools:
            // starts fetching as soon as a tool block closes while the model is
            // still streaming sibling calls or prose. Coalesced via inFlightPrewarm.
            onStreamToolCallReady: streamTurn && !forceAnswerRound ? (call) => {
                if (!CACHEABLE_TOOLS.has(call.name)) return;
                if (!seatAllows(allowedTools, call.name)) return;
                if (planMode && isBlockedInPlanMode(call.name)) return;
                if (options?.signal?.aborted) return;
                const key = prewarmKey(turnIntentKey, toolCacheKey(call, chartCacheScope(defaultSymbol, chartInterval)));
                if (prewarmedKeys.has(key) || inFlightPrewarm.has(key)) return;
                prewarmedKeys.add(key);
                const p = executeDeskTool(call, {
                    defaultSymbol,
                    sessionId,
                    signal: options?.signal,
                    trades,
                    chartInterval,
                    chartLevels,
                    chartDrawings,
                    liveMarkPrice,
                    formingCandle,
                    getLiveMarkPrice,
                    getFormingCandle,
                    getChartSnapshot,
                    artifactOwner,
                    allowedTools,
                    memoryEnabled,
                    lastUserMessage,
                    memoryRecipe,
                    untrustedSeen,
                    modelName: config.selectedModel,
                    providerId: config.id,
                    planMode,
                });
                inFlightPrewarm.set(key, p);
                void p.finally(() => {
                    if (inFlightPrewarm.get(key) === p) inFlightPrewarm.delete(key);
                }).catch(() => { /* speculative pre-warm never aborts a live stream */ });
            } : undefined,
            // An answer-only repair takes the tools away; on `lastStep` only
            // terminal decision tools (`emit_signal` / `present_trade` / `decline_trade`)
            // remain offered so the seat lands a clean verdict instead of burning
            // its final round on another lookup.
            tools: offeredTools,
            // The FIRST round can force a tool call so a seat never argues
            // from zero data; later rounds stay 'auto' (the seat may stop).
            toolChoice: forceAnswerRound
                ? 'none'
                : nativeTools
                    ? (round === 0 && requireFirstToolRound && offeredTools?.length ? 'required' : 'auto')
                    : undefined,
            // A repair may EXCEED the caller's budget — `Math.min` here was
            // the front half of the empty-thinking bug: a 400-token
            // clarification was re-asked at 400 tokens, where the thinking
            // that starved it the first time starved it again.
            maxTokens: repairMaxTokens
                ? Math.max(repairMaxTokens, Math.min(options?.maxTokens ?? DESK_ROUND_MAX_TOKENS, DESK_ROUND_MAX_TOKENS))
                : Math.min(options?.maxTokens ?? DESK_ROUND_MAX_TOKENS, DESK_ROUND_MAX_TOKENS),
            // Only a repaired round overrides; otherwise the caller's tier rides
            // the wire exactly as it was set.
            ...(repairEffort ? { reasoningEffort: repairEffort } : {}),
        };
        // Every round re-fits the array: the payloads THIS turn appended are the
        // reason it needs refitting, and the oldest ones are the reason it can.
        // Compacting here rather than once at entry is what stops an eight-round
        // turn from growing past the window in round five.
        const outbound = compactOutbound(config, messages, roundOptions.maxTokens, onToolEvent);
        microCompactCharsTotal += outbound.microCompactChars;
        // A skill the seat read is a procedure it is still following; when
        // compaction takes the body, this request gets a bounded restoration —
        // or, with no room, a notice naming what to re-open. It rides only the
        // outbound copy: the loop's history keeps the real bytes and every tool
        // pair stays intact.
        const carry = carryOverSkillBodies(outbound.messages, skillBodiesThisTurn, {
            windowTokens: outbound.windowTokens,
            ceilingTokens: outbound.ceilingTokens,
            afterTokens: outbound.afterTokens,
        });
        const outboundMessages = carry.messages;
        const turnOptions = { ...roundOptions, maxTokens: outbound.maxTokens };
        const roundStartedAt = Date.now();
        let turn: import('../providers/GenericProviderService').ChatTurnResult;
        try {
            turn = await (streamTurn
                ? runStreamingTurn(streamTurn, config, outboundMessages, turnOptions, onTextDelta, onToken, onStreamReset)
                : sendTurn(config, outboundMessages, turnOptions)
            ).finally(() => { modelMs += Date.now() - roundStartedAt; });
        } catch (stepErr) {
            const recovery = classifyStepRecovery(stepErr);
            if (recovery === 'trim_media' && !mediaTrimRecovered && round < MAX_DESK_TOOL_ROUNDS - 1 && !options?.signal?.aborted) {
                mediaTrimRecovered = true;
                const pruned = pruneHistoryImages(messages, 0);
                messages.splice(0, messages.length, ...pruned.messages);
                onToolEvent?.('desk recovery · request payload too large — trimmed prior chart images and retrying');
                onStreamReset?.();
                continue;
            }
            if (recovery === 'require_signature' && !signatureRecovered && round < MAX_DESK_TOOL_ROUNDS - 1 && !options?.signal?.aborted) {
                signatureRecovered = true;
                repairEffort = 'off';
                onToolEvent?.('desk recovery · route rejected unsigned thinking — retrying without thinking block');
                onStreamReset?.();
                continue;
            }
            throw stepErr;
        }
        reasoning = [reasoning, turn.reasoning].filter(Boolean).join('\n');
        finalText = turn.text || '';
        // The round right after a continuation request carries the seat's
        // FINISHED sentence; the partial it continues lives only here, so the
        // answer the loop returns (and the row the trader reads) is the whole
        // text, not the second half. Consumed once — a later round's text is
        // its own, never a second splice.
        if (continuationPrefix) {
            if (round === continuationRoundIndex && finalText) {
                finalText = continuationPrefix + finalText;
            }
            continuationPrefix = '';
        }

        let calls = turn.toolCalls.length
            ? turn.toolCalls.map(c => ({
                id: c.id,
                name: c.name,
                arguments: c.arguments,
            }))
            : parseTextToolCalls(turn.text);

        if (!calls.length) {
            // SELF-HEAL: the model TRIED to call a tool but emitted a
            // malformed block (e.g. <tool_call><function=name>). Instead of
            // ending the turn with raw markup in the answer, bounce a
            // syntax-error correction back so it fixes its own tool calling
            // — bounded by the same round budget as everything else.
            const syntaxError = malformedToolCallReason(finalText);
            if (syntaxError && round < MAX_DESK_TOOL_ROUNDS - 1 && !options?.signal?.aborted) {
                // A cut-off call needs a DIFFERENT repair than a malformed one:
                // asking for an exact re-emission asks for the same cut.
                const truncatedCall = looksTruncatedToolCall(finalText);
                onToolEvent?.(truncatedCall
                    ? 'tool syntax · cut off mid-call — asking for a shorter one'
                    : 'tool syntax · malformed call — self-healing');
                onStreamReset?.();
                // A repaired syntax round is a recovered run too: the wire
                // counted whatever it sent, and a notice about a wound that was
                // treated is noise over the whole answer.
                recoveryPending = true;
                messages.push({ role: 'assistant', content: finalText.slice(0, 2000) });
                messages.push({
                    role: 'user',
                    // Marked because the trader's own request shares this role:
                    // an unmarked repair reads as the human scolding the seat,
                    // and it is the harness that detected the syntax.
                    content: harnessTurn(truncatedCall
                        ? 'TOOL CALL INCOMPLETE - your last message was CUT OFF part-way through, so nothing ran. '
                            + 'Make it fit: one tool, the fewest arguments, no prose. Emit EXACTLY:\n'
                            + '<tool_call name="TOOL_NAME">{"arg":"value"}</tool_call>\n'
                            + 'If the call will not fit, answer from what you already have and name what you did not look up.'
                        : 'TOOL CALL ERROR - your last message was not a valid tool call: you emitted '
                            + `${syntaxError}.\n`
                            + 'Emit EXACTLY:\n'
                            + '<tool_call name="TOOL_NAME">{"arg":"value"}</tool_call>\n'
                            + 'One JSON object (real quotes), one block per tool, closed with </tool_call>. '
                            + 'Re-emit your tool call(s) now - no prose, and never invent tool results.'),
                });
                continue;
            }
            // AN EMPTY ROUND: no call, no word. Three wires produce it — the
            // message stopped at its own token ceiling, the gateway sent no
            // stop signal at all, or the route put everything in the reasoning
            // channel and stopped clean. The trader sees the same thing for
            // all three: an answer that never arrived. Returning here is how
            // this bug reached the transcript; the round is re-asked instead.
            //
            // The first re-ask doubles the room (the old Math.min clamp made
            // that a no-op for a caller with a small budget) and steps the
            // tier down. The second removes the thinking channel and the
            // tools, so the round can only produce words. Silent on purpose:
            // the trader does not need to watch the harness treat a wound it
            // has already healed.
            const spokeOnlyInReasoning = !!(turn.reasoning ?? '').trim() && turn.finishReason === 'stop';
            const emptyRound = !finalText.trim() && (
                turn.truncated
                || turn.finishReason === 'unknown'
                || spokeOnlyInReasoning
            );
            if (
                emptyRound
                && thinkingRepairs < MAX_THINKING_REPAIRS
                && round < MAX_DESK_TOOL_ROUNDS - 1
                && !options?.signal?.aborted
            ) {
                const thisRoundBudget = outbound.maxTokens;
                thinkingRepairs += 1;
                recoveryPending = true;
                onStreamReset?.();
                if (thinkingRepairs === 1) {
                    repairEffort = stepEffortDown(options?.reasoningEffort ?? 'high');
                    repairMaxTokens = Math.max(thisRoundBudget * 2, DESK_ROUND_MAX_TOKENS);
                    messages.push({
                        role: 'user',
                        content: harnessTurn(
                            'YOUR LAST MESSAGE WAS CUT OFF before you finished thinking, so nothing arrived. '
                            + 'Do not re-reason from the start. Emit ONE tool call with the fewest arguments, '
                            + 'or write the reply you already have and say what you did not look up.',
                        ),
                    });
                } else {
                    repairEffort = 'off';
                    forceAnswerRound = true;
                    messages.push({
                        role: 'user',
                        content: harnessTurn(
                            'Two attempts produced no visible answer. Answer IN WORDS now, without thinking and '
                            + 'without calling a tool. If the data you need is missing, say which fact is missing '
                            + 'and answer with what you do have.',
                        ),
                    });
                }
                continue;
            }
            // A PARTIAL-TEXT TRUNCATION: the round streamed words AND hit the
            // token ceiling — or stopped "clean" with a code fence still open,
            // which is the same incompleteness wearing a stop signal. Returning
            // here ships a half answer; ONE bounded continuation hands the
            // partial back and asks the seat to finish its own sentence.
            // Deliberately after the two repairs above: a cut-off tool CALL has
            // its own repair, and an empty round has the thinking one.
            const unclosedFence = ((finalText.match(/```/g) ?? []).length % 2) === 1;
            const partialTruncated = turn.truncated
                || (turn.finishReason === 'stop' && unclosedFence);
            if (
                finalText.trim()
                && partialTruncated
                && !continuationSent
                && round < MAX_DESK_TOOL_ROUNDS - 1
                && !options?.signal?.aborted
            ) {
                continuationSent = true;
                continuationPrefix = finalText;
                continuationRoundIndex = round + 1;
                recoveryPending = true;
                // The continuation gets the room the truncated attempt lacked —
                // otherwise it writes the same answer into the same ceiling.
                repairMaxTokens = Math.max(repairMaxTokens ?? 0, outbound.maxTokens * 2);
                // No onStreamReset: the painted bubble keeps the partial and the
                // continuation's deltas flow after it, so the trader watches one
                // answer finish instead of watching its first half vanish.
                messages.push({ role: 'assistant', content: finalText });
                messages.push({
                    role: 'user',
                    content: harnessTurn(
                        'YOUR LAST MESSAGE WAS CUT OFF at the token ceiling mid-sentence. '
                        + 'Continue it from exactly where it stopped — do not restate what is already there, '
                        + 'do not start over, and do not re-run a lookup you already made. Finish the answer.',
                    ),
                });
                continue;
            }
            const strippedFinal = stripTextToolCalls(finalText);
            const paintedMarkup = strippedFinal.trim() !== finalText.trim();
            if (paintedMarkup) {
                // Budget-exhausted malformed attempt: the broken block was
                // already painted live, and no round is left to self-heal it.
                // Wipe the bubble so raw markup never stands as the answer.
                onStreamReset?.();
            }
            const recovered = recoveryPending
                && !partialTruncated
                && turn.finishReason === 'stop'
                && !!finalText.trim();
            // A clean NO-TOOL answer settles the turn here, before the loop's
            // shared exit — clear the ephemeral plan on BOTH exits so a
            // remount can never resurrect a stale pill.
            clearTurnPlan(sessionId ?? '');
            return {
                messages,
                finalText: strippedFinal.trim()
                    ? strippedFinal
                    : paintedMarkup
                        ? 'I tried to call a tool but used the wrong format, so nothing ran — ask me again and I will retry with the right call.'
                        : finalText,
                reasoning,
                usedTools,
                endedWithToolCalls: false,
                ...(recovered ? { recoveredFromTruncation: true } : {}),
                ...(steeredThisTurn ? { steered: true } : {}),
                microCompactChars: microCompactCharsTotal,
                loadedSkills: skillBodiesThisTurn,
                ...(paintedMarkup ? { repaintFinal: true } : {}),
            };
        }

        // Cap parallel tools per round.
        calls = calls.slice(0, 3);

        // ── Mid-turn steering (pi-style two-speed input) ───────────────────
        // A message typed while tools ran is polled HERE — the moment this
        // round's calls are known, BEFORE the next round executes them. The
        // remaining calls are skipped with SYNTHETIC pair-valid results (one
        // 'tool' reply per assistant tool_call id, or a harness note on the
        // text protocol) so a strict provider never sees a tool_call without
        // its reply, and the steering rides into the next round as a user
        // message. The runner paints the trader's row via onSteered.
        const steeringText = takeSteering?.() ?? null;
        if (steeringText) {
            onSteered?.(steeringText);
            onToolEvent?.('trader steered mid-turn — remaining lookups skipped');
            steeredThisTurn = true;
            const { buildSteerSyntheticMessages } = await import('../trade/steeringProtocol');
            for (const msg of buildSteerSyntheticMessages({ assistantMessage: turn.assistantMessage ?? null, text: turn.text }, steeringText)) {
                messages.push(msg);
            }
            continue;
        }

        // ── Repeat-call guard ──────────────────────────────────────────────
        // Re-asking for a payload the seat already has is the most common way
        // this three-round budget dies with one round of real data in it: the
        // result cache cheerfully replays the same kilobytes, the seat reads a
        // replay as "I still have no answer", and asks again — so it spends its
        // remaining rounds fetching rather than thinking. A short pointer beats
        // the payload: same information, and it says what to do with it.
        //
        // Only tools the cache ALREADY declares byte-stable inside the TTL take
        // part. A stamped tool re-appends this call's live price, so its second
        // answer genuinely differs; and every non-cacheable tool (local state,
        // writes, `get_price_snapshot`'s did-it-move check, the mailbox, forged
        // tools) must run every time, exactly as the cache policy says.
        const replays: DeskToolResult[] = [];
        const fresh: DeskToolCall[] = [];
        /** call.id → the key to mark answered, but ONLY once the call has
         *  actually come back with data. */
        const gateKeyByCallId = new Map<string, string>();
        for (const call of calls) {
            if (!isRepeatGatedTool(call.name)) { fresh.push(call); continue; }
            const key = toolCacheKey(call, chartCacheScope(defaultSymbol, chartInterval));
            const answeredAt = answeredThisTurn.get(key);
            // Gate only while the bytes the seat already holds are still the
            // ones the cache would hand it. A debate turn streams for far longer
            // than the TTL, so an untimed gate kept asserting "the data has not
            // changed" about a book that had since expired — and, unlike the
            // cache hit below, it bypassed `cacheAgeNote` entirely, so the seat
            // was never told the age at all.
            if (answeredAt !== undefined && Date.now() - answeredAt < TOOL_CACHE_TTL_MS) {
                replays.push({
                    toolCallId: call.id, name: call.name, ok: true,
                    content: repeatCallNotice(call.name, toolLabel(call.name), Date.now() - answeredAt),
                });
                // No "already fetched this turn" event line: the replayed call
                // still gets its own digest row below, so a second line naming
                // the cache was status noise the transcript could not use.
                continue;
            }
            if (call.id) gateKeyByCallId.set(call.id, key);
            // Marked NOW, before it has an answer, so a seat that asks for the
            // same thing three times in ONE reply is gated on calls two and
            // three too. Reverted below if the call does not come back with
            // data.
            answeredThisTurn.set(key, Date.now());
            fresh.push(call);
        }
        calls = fresh;

        // Pre-tool streamed text in a round that invoked tools is preamble /
        // protocol tags, never the final public answer: fold any plain preamble
        // into reasoning if needed and clear the live bubble before tools run so
        // Thinking -> Tool Execution -> Output stays strictly ordered.
        if (streamTurn && (calls.length > 0 || replays.length > 0)) {
            const preToolProse = stripTextToolCalls(turn.text).trim();
            // Native reasoning and plain preamble are separate channels. Keep
            // both when a round emits both; only skip an exact repeat that the
            // native trace already contains.
            if (preToolProse && !turn.reasoning.includes(preToolProse)) {
                options?.onReasoning?.(preToolProse);
                reasoning = [reasoning, preToolProse].filter(Boolean).join('\n');
            }
            onStreamReset?.();
        }

        const chartSymbol = (defaultSymbol ?? '').trim().toUpperCase();
        const reportedResults = new WeakSet<DeskToolResult>();
        const reportToolCompletion = (r: DeskToolResult): void => {
            if (reportedResults.has(r)) return;
            reportedResults.add(r);
            if (r.ok) toolsRunThisTurn.add(r.name);
            onToolEnd?.(r);
            const foreign = r.symbol && r.symbol.toUpperCase() !== chartSymbol ? r.symbol : null;
            const label = digestToolResult(r.name, r.ok, r.content, foreign);
            onToolEvent?.(label);
            if (onToolPayload) {
                const artifact = findArtifactIdIn(r.content);
                const seen = findClipIn(r.content);
                onToolPayload({
                    toolCallId: r.toolCallId,
                    name: r.name,
                    label,
                    ok: r.ok,
                    artifact,
                    ...(seen ? { kept: seen.kept, total: seen.total } : {}),
                    text: artifact ? '' : r.content,
                });
            }
        };

        // Emit tool-started events BEFORE executing any call (including
        // executeExtraTool / forged / built-in) so the UI renders each tool in
        // its active "calling..." state while executing, never after settling.
        for (const c of calls) {
            onToolCall?.(c.name);
            onToolStart?.(c);
            onToolEvent?.(`calling ${toolLabel(c.name)}…`);
        }

        // Extra tools (debate mailbox) execute here — they touch orchestration
        // state and must not go through the pure market-data executor.
        const extraResults: DeskToolResult[] = [];
        const coreCalls: DeskToolCall[] = [];
        const budgetExceeded = (): boolean => harnessElapsed() >= DESK_TURN_BUDGET_MS;
        const budgetReceipt = (call: DeskToolCall): DeskToolResult => ({
            toolCallId: call.id,
            name: call.name,
            ok: false,
            content: dataUnavailable(
                toolLabel(call.name),
                `the turn used its ${Math.round(DESK_TURN_BUDGET_MS / 1000)}s budget before this lookup could run`,
                'Answer from what you already have and name what you did not get to.',
            ),
        });
        for (const call of calls) {
            // Self-healing malformed native JSON replay: pair an explicit JSON
            // syntax error with the call id so the model corrects itself next
            // round instead of crashing or running with `{ raw }`.
            const invalidRaw = invalidToolCallRawJson(call);
            if (invalidRaw !== null) {
                const invalidReceipt = buildInvalidJsonToolResult(call, invalidRaw);
                extraResults.push(invalidReceipt);
                reportToolCompletion(invalidReceipt);
                continue;
            }
            // Last-step cutoff: block non-terminal calls that arrived via text
            // protocol on the final round while permitting terminal decisions.
            if (lastStep && !TERMINAL_DECISION_TOOLS.has(call.name)) {
                const lastStepReceipt = buildLastStepToolRejection(call);
                extraResults.push(lastStepReceipt);
                reportToolCompletion(lastStepReceipt);
                continue;
            }
            if (planMode && isBlockedInPlanMode(call.name)) {
                const locked: DeskToolResult = {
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
                extraResults.push(locked);
                reportToolCompletion(locked);
                continue;
            }
            // LOOK BEFORE YOU LEAP. The first emit_signal / present_trade for a
            // coin+direction in a turn is HELD when the graded record holds
            // similar past calls: the seat gets that record (learning/caseBook)
            // and re-issues the call — unchanged, revised, or as decline_trade.
            // A human trader's "I have been here before", enforced in code so
            // it cannot be skipped; at most one extra round per pair per turn.
            if ((call.name === 'emit_signal' || call.name === 'present_trade') && !planMode) {
                if (!heldThisTurn.has(call.name)) recordUsage('commit.attempted');
                // The trader's standing "before any signal, run X" rules.
                const ruleHold = await beforeCommitHoldFor(call, toolsRunThisTurn);
                if (ruleHold) {
                    noteHeld('before_commit', call);
                    extraResults.push(ruleHold);
                    reportToolCompletion(ruleHold);
                    continue;
                }
                const held = await recallHoldFor(call, defaultSymbol ?? undefined, recallShown, getChartSnapshot, viewedSkillSlugs);
                if (held) {
                    noteHeld('recall_hold', call);
                    extraResults.push(held);
                    reportToolCompletion(held);
                    continue;
                }
                const priorHold = heldThisTurn.get(call.name);
                if (priorHold) {
                    heldThisTurn.delete(call.name);
                    const same = sameCommitArgs(priorHold.args, call.arguments);
                    if (priorHold.kinds.has('before_commit')) recordUsage(same ? 'before_commit.committed_same' : 'before_commit.committed_changed');
                    if (priorHold.kinds.has('recall_hold')) recordUsage(same ? 'recall_hold.committed_same' : 'recall_hold.committed_changed');
                }
            }
            const idempotentHit = checkTurnIdempotency(turnIntentKey, call.name, call.arguments);
            if (idempotentHit) {
                const cachedReceipt: DeskToolResult = {
                    toolCallId: call.id,
                    name: call.name,
                    ok: idempotentHit.ok,
                    content: `${idempotentHit.content}\n[idempotent replay — skipped duplicate ${call.name} for this turn]`,
                };
                extraResults.push(cachedReceipt);
                reportToolCompletion(cachedReceipt);
                continue;
            }
            if (executeExtraTool) {
                // A Stop must abort the extra lane too: a chart write or a
                // mailbox send queued behind the signal must not run after the
                // trader stopped the turn. The budget is the other gate below.
                if (options?.signal?.aborted && call.name !== 'ask_user_input') {
                    const rejected = rejectedResult(call, `${call.name} rejected: the turn was stopped before this action ran.`);
                    extraResults.push(rejected);
                    reportToolCompletion(rejected);
                    continue;
                }
                // The extra lane (chart actions, mailbox, the human question) runs
                // BEFORE the core executor, so the budget must be checked here or
                // a chart write can still run past the turn's ceiling. The question
                // is exempt: its window is the human's, not a lookup's.
                if (budgetExceeded() && call.name !== 'ask_user_input') {
                    const receipt = budgetReceipt(call);
                    extraResults.push(receipt);
                    reportToolCompletion(receipt);
                    continue;
                }
                const latestSkill = latestViewedSkill();
                const callForExtra = call.name === 'present_trade'
                    && latestSkill
                    && typeof call.arguments?.skillSlug !== 'string'
                    && typeof call.arguments?.skill_slug !== 'string'
                    ? { ...call, arguments: { ...(call.arguments ?? {}), skillSlug: latestSkill } }
                    : call;
                const handled = await executeExtraTool(callForExtra);
                if (handled) {
                    const finalized = applyRepairBudget(handled);
                    if (finalized.ok) recordTurnIdempotency(turnIntentKey, call.name, call.arguments, finalized);
                    extraResults.push(finalized);
                    reportToolCompletion(finalized);
                    continue;
                }
            }
            coreCalls.push(call);
        }
        // Forged tools (model-authored recipes) execute through their own
        // hardened path BEFORE the built-in executor sees the calls — but the
        // SEAT POLICY applies here too: a restricted seat whose (merged) allow
        // list does not carry the custom_* name must not reach the forge
        // executor at all (the gate used to live only in the core executor,
        // and custom_* routed around it).
        const forgedResults: DeskToolResult[] = [];
        /** Answers to `load_tools` calls. The schemas themselves ride the NEXT
         *  round's request; this result only acknowledges and names what was
         *  unknown, so the seat does not re-ask blind. */
        const loadResults: DeskToolResult[] = [];
        const builtInCalls: DeskToolCall[] = [];
        // THE BUDGET IS ENFORCED FROM HERE DOWN, not merely announced: past
        // DESK_TURN_BUDGET_MS no NEW lookup runs — forged or built-in — each
        // pending call is answered with a receipt (an assistant turn must be
        // answered by a tool result or the provider rejects the transcript), and
        // the round loop ends so the caller streams the one worded reply the
        // wrap-up notice asked for (the 2026-10-27 audit L-9).
        const overBudget = budgetExceeded();
        for (const call of coreCalls) {
            if (call.name === 'load_tools') {
                const raw = call.arguments?.names;
                const requested = Array.isArray(raw) ? raw.filter((n): n is string => typeof n === 'string') : [];
                const loaded: string[] = [];
                const unknown: string[] = [];
                const blockedInPlanMode: string[] = [];
                for (const name of requested) {
                    if (planMode && isBlockedInPlanMode(name)) {
                        if (!blockedInPlanMode.includes(name)) blockedInPlanMode.push(name);
                        continue;
                    }
                    // Only a catalogued name THIS seat can call is loadable — the
                    // catalogue is the offer, and the seat allow-list still owns
                    // the permission.
                    if (!loadableAnySet.has(name)) { unknown.push(name); continue; }
                    loadedToolNames.add(name);
                    if (!loaded.includes(name)) loaded.push(name);
                }
                const loadedRes: DeskToolResult = {
                    toolCallId: call.id,
                    name: 'load_tools',
                    ok: true,
                    content: JSON.stringify({
                        loaded,
                        ...(blockedInPlanMode.length > 0
                            ? { blockedInPlanMode, planModeNote: 'Blocked while Plan Mode (read-only) is active.' }
                            : {}),
                        ...(unknown.length > 0
                            ? { unknown, note: 'Names must come from the TOOL CATALOGUE block.' }
                            : {}),
                    }),
                };
                loadResults.push(loadedRes);
                reportToolCompletion(loadedRes);
                continue;
            }
            if (!call.name.startsWith('custom_')) { builtInCalls.push(call); continue; }
            if (!seatAllows(allowedTools, call.name)) {
                const denied = rejectedResult(call, `${call.name} rejected: this tool is not available on this seat.`);
                forgedResults.push(denied);
                reportToolCompletion(denied);
                continue;
            }
            if (overBudget) {
                const receipt = budgetReceipt(call);
                forgedResults.push(receipt);
                reportToolCompletion(receipt);
                continue;
            }
            // A forged recipe is an HTTPS call the MODEL wrote, so it gets the
            // same per-call clock as a built-in reader. The sentinel keeps the
            // "not a forged tool after all" path distinguishable from a result.
            const FORGED_MISS = '__not_a_forged_tool__';
            const forged = await withinToolDeadline(
                call,
                async (signal) => (await executeForgedTool(call.name, call, signal ?? options?.signal))
                    ?? { toolCallId: call.id, name: call.name, ok: true, content: FORGED_MISS },
                options?.signal,
            );
            if (forged.content !== FORGED_MISS) {
                forgedResults.push(forged);
                reportToolCompletion(forged);
            }
        }
        const rawCoreResults = overBudget
            ? builtInCalls.map(c => {
                const r = budgetReceipt(c);
                reportToolCompletion(r);
                return r;
            })
            : builtInCalls.length > 0
            ? await executeDeskTools(builtInCalls, {
                defaultSymbol,
                // The SAME key the TurnPlanPill subscribes with. Without this
                // a real update_plan call stored under 'default' and no pill
                // ever rendered — a grant that existed only on paper.
                sessionId,
                prewarmScope: turnIntentKey,
                signal: options?.signal,
                trades,
                chartInterval,
                chartLevels,
                chartDrawings,
                liveMarkPrice,
                formingCandle,
                getLiveMarkPrice,
                getFormingCandle,
                getChartSnapshot,
                artifactOwner,
                // Enforce the seat's allow-list in the EXECUTOR, not just in
                // what's offered: text-protocol seats can emit a tag for any
                // tool, and these calls bypass the offer-time filter.
                allowedTools,
                memoryEnabled,
                lastUserMessage,
                memoryRecipe,
                skillSlugsRead: [...viewedSkillSlugs],
                skillReview: { indexVersion: skillIndexVersion, opened: openedSkillVersions },
                untrustedSeen,
                modelName: config.selectedModel,
                providerId: config.id,
                planMode,
                onSlowCall: label => onToolProgress?.(`${label} · still working…`),
                // A UI listener is not part of the tool protocol. If one
                // throws, the round must still append this result and continue
                // — never abort a live seat because a chart/panel subscriber
                // had a bug.
                onResult: r => {
                    try {
                        applyRepairBudget(r);
                        reportToolCompletion(r);
                    } catch (e) {
                        console.warn('[DeskTools] onResult listener threw; tool round continues:', e);
                    }
                },
            })
            : [];
        const coreResults = rawCoreResults.map(r => {
            const finalized = applyRepairBudget(r);
            if (finalized.ok) {
                const matchedCall = builtInCalls.find(c => c.id === finalized.toolCallId);
                if (matchedCall) {
                    recordTurnIdempotency(turnIntentKey, matchedCall.name, matchedCall.arguments, finalized);
                }
            }
            return finalized;
        });
        const results = [...replays, ...extraResults, ...forgedResults, ...loadResults, ...coreResults];
        // What the seat actually read this turn. A bundled-file read is not the
        // procedure, so it never overwrites the body for that slug.
        for (const r of coreResults) {
            if (!r.ok) continue;
            if (r.skillIndexVersion) skillIndexVersion = r.skillIndexVersion;
            if (r.skillRead) openedSkillVersions.set(r.skillRead.slug, r.skillRead.version);
        }
        for (const r of results) {
            if ((r.name !== 'skill_view' && r.name !== 'skill_reader' && r.name !== 'read_skill') || !r.ok) continue;
            const call = calls.find(c => c.id === r.toolCallId);
            const slug = r.skillRead?.slug
                ?? (typeof call?.arguments?.skill === 'string' ? call.arguments.skill.trim() : '');
            const filePath = typeof call?.arguments?.file_path === 'string' ? call.arguments.file_path.trim() : '';
            if (slug && !filePath) {
                // Re-reading a skill moves it to the end: the restoration order
                // and attribution pick the most recently opened skill.
                recordViewedSkill(slug, r.content, r.skillRead?.version);
            }
        }
        if (forgedResults.length > 0 || coreResults.some(r =>
            UNTRUSTED_RESULT_TOOLS.has(r.name) || r.name.startsWith('mcp__'))) {
            untrustedSeen = true;
        }
        usedTools.push(...results.map(r => r.name));
        // A call keeps its gate only if it came back with DATA.
        // `DATA_UNAVAILABLE:` usually means the exchange blinked for a second,
        // and gating the retry would delete the seat's only recovery path —
        // turning one bad second of network into a whole turn argued from
        // nothing.
        for (const r of results) {
            const key = gateKeyByCallId.get(r.toolCallId);
            if (!key) continue;
            if (r.ok && !isDataUnavailable(r.content)) answeredThisTurn.set(key, Date.now());
            else answeredThisTurn.delete(key);
        }
        // Any remaining result not emitted incrementally above (e.g. replays):
        for (const r of results) {
            reportToolCompletion(r);
        }
        // persist proposal/custom tool side-effects (the transcript's
        // "Saved to memory"-style status rows). The loop does not know seat
        // names — the caller stamps them; the moderator path defaults here.
        if (onToolAction) {
            for (const r of results.filter(isActionableToolResult)) {
                const action = toolActionFromResult(r.name, r.ok, r.content, speaker);
                if (action) onToolAction(action);
            }
        }

        if (nativeTools && turn.assistantMessage?.tool_calls?.length) {
            // Only the sliced (≤3) calls get results — push an assistant
            // message whose tool_calls match EXACTLY those ids, else the
            // OpenAI-compatible provider sees a call with no matching
            // tool reply and 400s the whole seat.
            const executedIds = new Set(results.map(r => r.toolCallId));
            const paired = turn.assistantMessage.tool_calls.filter(tc => executedIds.has(tc.id));
            if (paired.length === 0) {
                // Nothing executed (all skipped): don't push an orphan
                // assistant turn — fall through to the text protocol shape.
                const cleaned = stripTextToolCalls(turn.text);
                if (cleaned) messages.push({ role: 'assistant', content: cleaned });
            } else {
                messages.push({ ...turn.assistantMessage, tool_calls: paired });
                for (const result of results) {
                    messages.push({
                        role: 'tool',
                        tool_call_id: result.toolCallId,
                        // Fenced, like the text-protocol branch: a tool result
                        // is retrieved DATA, and the rule that says so has to
                        // travel with it on this path too.
                        content: fencedToolResult(result),
                    });
                }
                // A captured chart image (`inspect_chart_image`) rides AFTER
                // the tool results as its own user-role note, so every
                // tool_call_id keeps its paired tool message AND a
                // vision-capable seat receives the pixels. Text-protocol
                // seats keep the text receipt only.
                const imageResult = results.find(r => r.ok && r.imagePart?.image_url?.url);
                if (imageResult?.imagePart) {
                    messages.push({
                        role: 'user',
                        content: [
                            { type: 'text', text: `[${imageResult.name}] The chart image below was captured from the live canvas — visually inspect it alongside the tool data above.` },
                            imageResult.imagePart,
                        ],
                    });
                }
            }
        } else {
            // Text protocol: keep the assistant text (minus tags) and inject results as user context.
            const cleaned = stripTextToolCalls(turn.text);
            if (cleaned) messages.push({ role: 'assistant', content: cleaned });
            messages.push({
                role: 'user',
                content: harnessTurn(`${formatToolResultsForModel(results)}\n\nContinue. If you have enough, write the public Floor reply now.`),
            });
        }

        if (overBudget) {
            appendTurnNotice(messages, `TIME IS UP — this turn spent its ${Math.round(DESK_TURN_BUDGET_MS / 1000)}s budget, so no further lookups will run. Answer now from what is above, and name what you did not get to.`);
            onToolEvent?.('desk guard · time budget spent — asking for a reply now');
            break;
        }

        // Signature must carry canonicalized ARGUMENTS (recursively sorted keys)
        // so `{a:1,b:2}` and `{b:2,a:1}` produce identical stall/failure hashes.
        for (const c of calls) {
            const args = typeof c.arguments === 'string' ? c.arguments : canonicalizeArgsForHash(c.arguments ?? {});
            callHistory.push(`${c.name}:${args}`);
            // Outcomes are joined by the call id, never by array position:
            // results are assembled as [replays, extra, forged, load, core].
            const outcome = results.find(r => r.toolCallId === c.id);
            callOutcomeHistory.push({
                name: c.name,
                args,
                round,
                dataUnavailable: isDataUnavailable(outcome?.content ?? ''),
                ok: outcome?.ok === true,
                // STRUCTURAL refusal only: ok:false AND a leading marker or
                // typed repair rejection. A successful lookup whose queried text
                // merely CONTAINS the word "rejected" must not count as failed.
                refused: outcome?.ok === false
                    && (/^\s*(?:[a-z0-9_ -]+\s+)?(?:rejected|refused):/i.test(outcome?.content ?? '')
                        || /"kind"\s*:\s*"typed_repair_rejection"/.test(outcome?.content ?? '')),
            });
        }
        if (calls.length > 0 || replays.length > 0) {
            const roundNames = [...calls.map(c => c.name), ...replays.map(r => r.name)];
            if (roundNames.some(n => DECISION_OR_WRITE_TOOLS.has(n))) {
                consecutiveReadOnlyRounds = 0;
            } else {
                consecutiveReadOnlyRounds += 1;
                if (consecutiveReadOnlyRounds >= 4 && !readOnlyConvergeSent) {
                    readOnlyConvergeSent = true;
                    appendTurnNotice(
                        messages,
                        'CONVERGE — you have completed 4 consecutive read-only tool rounds without a decision. Synthesize your verdict now from the evidence above, or call present_trade / decline_trade / Wait. An alert exists only once watch_price or wake_me has returned its id; never write that one is armed without it.',
                    );
                    onToolEvent?.('desk guard · 4 read-only rounds — asking for verdict now');
                }
            }
        }
        const stalled = detectStalledLoop(callHistory);
        const failedTwice = detectConsecutiveToolFailures(callOutcomeHistory);
        const elapsed = harnessElapsed();
        if (!wrapUpSent && elapsed >= DESK_TURN_BUDGET_MS * DESK_TURN_WRAPUP_AT) {
            wrapUpSent = true;
            appendTurnNotice(messages, `TIME — this turn is near its ${Math.round(DESK_TURN_BUDGET_MS / 1000)}s ceiling. Write your reply now from what you already have, and name what you did not get to rather than filling the gap with a guess.`);
        }
        if (stalled) {
            appendTurnNotice(messages, 'REPEAT — you have already asked for exactly this and the answer has not changed. Do not call another tool: answer from what is above, and say what is still unknown.');
            onToolEvent?.('desk guard · repeated call — asking for a reply now');
            // Ending HERE keeps the caller's existing contract: an exhausted
            // round budget reports `endedWithToolCalls: true`, so the surface
            // streams the one worded reply the notices just asked for.
            break;
        }
        if (failedTwice) {
            // Structured, machine-readable stall notice: the seat can see the
            // exact (tool, args) it must stop retrying instead of guessing
            // which of four refusals the prose refers to. Same break contract
            // as the generic repeat guard — one worded reply, no burned rounds.
            appendTurnNotice(messages, JSON.stringify({
                kind: 'tool_stall',
                reason: 'same_tool_failed_twice',
                tool: failedTwice.name,
                args: failedTwice.args,
                instruction: 'Do not call this tool again this turn. Answer from what is above and name what is still unknown; ask the trader if a decision is needed.',
            }));
            onToolEvent?.(`desk guard · ${failedTwice.name} failed twice — structured stall notice`);
            break;
        }
    }

    // The turn has settled (clean answer, guard break, or budget exit): the
    // ephemeral plan must not survive into the next turn's pill.
    clearTurnPlan(sessionId ?? '');
    return {
        messages,
        finalText: stripTextToolCalls(finalText),
        reasoning,
        usedTools,
        endedWithToolCalls: true,
        ...(steeredThisTurn ? { steered: true } : {}),
        microCompactChars: microCompactCharsTotal,
        loadedSkills: skillBodiesThisTurn,
    };
}

export async function* streamChatWithDeskTools(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: StreamWithDeskToolsOptions,
): AsyncGenerator<string, void, unknown> {
    const enabled = options?.enabled !== false && getHarnessSettings().deskToolsEnabled;
    if (!enabled) {
        yield* streamChatRequest(config, messages, options);
        return;
    }

    // One tool turn, one cache. The reads this caches are market reads a seat
    // re-checks inside a single run; a NEW run must not be handed the previous
    // run's order book. The clear used to sit at the debate start and went with
    // the engine, leaving a live cache with no invalidation — which silently
    // widened the 30s TTL to "any time between two runs". It lives here because
    // every tool turn passes through this generator, and a caller-side clear is
    // a clear a future caller can forget.
    clearDeskToolCache();

    // The deterministic pre-read (utils/memoryHints), on EVERY model: a plain
    // string match of the trader's own message against the memory index and the
    // skill slugs, and on a hit the harness attaches the matched record's own
    // body — at most two, never a sensitive one — so the answer is decided with
    // the fact in front of it instead of relying on the seat to go fetch it.
    // Forgetting is not a weakness only small models have, and the cost is
    // bounded by the match: a message that names nothing adds zero bytes, and
    // this runs before the first token, so no answer waits on it. A skill is
    // only NAMED — a procedure body is never injected unasked. The block rides
    // the user role inside the harness's own marker, the same voice the tool
    // nudges use, so the seat can tell the trader's words from the app's.
    let outbound = messages;
    if (options?.memoryEnabled !== false) {
        try {
            const { listProfileMemories } = await import('../learning/facts/readFacts');
            const last = messages[messages.length - 1];
            const lastText = typeof last?.content === 'string'
                ? last.content
                : Array.isArray(last?.content)
                    ? last.content.filter(p => p?.type === 'text').map(p => p.text).join('\n')
                    : '';
            const matchText = (options?.lastUserMessage && options.lastUserMessage.trim())
                ? extractTraderQuestion(options.lastUserMessage)
                : extractTraderQuestion(lastText);
            const hints = buildMemoryHints(
                matchText,
                listProfileMemories().map(e => ({
                    slug: e.slug, description: e.description, aliases: e.aliases,
                    sensitive: e.sensitive, body: e.body,
                })),
                // A candidate hypothes is not a rule: memoryHints must never
                // tell the seat to open one as if its description were a task
                // match. Only confirmed skills are named here — and only
                // in-format ones: "open `slug` before acting" is a POINTER,
                // the same class b194652c gated in scan_setups, so it goes
                // through the same `usableSkillRows` predicate and never
                // points at a note.
                usableSkillRows(skillIndexRows()).map(r => ({ slug: r.slug, description: r.description })),
            );
            if (hints.length > 0 && last) {
                const hintBlock = harnessTurn(hints.join('\n'));
                const injectBeforeQuestion = (rawText: string): string => {
                    const markerIdx = rawText.lastIndexOf(TRADER_QUESTION_MARKER);
                    if (markerIdx !== -1) {
                        const before = rawText.slice(0, markerIdx).trimEnd();
                        const questionPart = rawText.slice(markerIdx);
                        return before
                            ? `${before}\n\n${hintBlock}\n\n${questionPart}`
                            : `${hintBlock}\n\n${questionPart}`;
                    }
                    return rawText.trim() ? `${hintBlock}\n\n${rawText}` : hintBlock;
                };
                const nextContent = typeof last.content === 'string'
                    ? injectBeforeQuestion(last.content)
                    : Array.isArray(last.content)
                        ? last.content.map((part, idx) => (idx === 0 && part?.type === 'text'
                            ? { ...part, text: injectBeforeQuestion(part.text) }
                            : part))
                        : last.content;
                outbound = messages.slice(0, -1).concat([{
                    ...last,
                    content: nextContent,
                }]);
            }
        } catch (err) {
            console.warn('[DeskTools] memory hint pass skipped:', err instanceof Error ? err.message : String(err));
        }
    }

    const nativeTools = hasNativeTools(config.apiFormat);
    const {
        defaultSymbol,
        memoryEnabled,
        memoryRecipe,
        lastUserMessage: optsLastUserMessage,
        afterToolsNudge,
        chartInterval,
        chartLevels,
        chartDrawings,
        liveMarkPrice,
        formingCandle,
        getLiveMarkPrice,
        getFormingCandle,
        getChartSnapshot,
        onToolEvent,
        onToolProgress,
        onToolCall,
        onToolStart,
        onToolEnd,
        onToken,
        onToolAction,
        // NOT part of `chatOptions`: the loop reads this off its OWN parameters,
        // so leaving it in the rest-spread meant it was forwarded to the provider
        // request and never to the payload sink (the 2026-10-27 audit L-3).
        onToolPayload,
        onStreamReset,
        allowedTools,
        goalAllowedTools,
        trades,
        mailbox,
        mailboxSeat,
        mailboxRound,
        onMailSent,
        requireFirstToolRound,
        executePanelTool,
        captureChartPng,
        planMode = false,
        ...chatOptions
    } = options || {};

    // Debate mailbox: merge the floor-messaging tools into the
    // desk set so a seat's turn can carry real send_message/read_message
    // tool calls alongside market lookups. Dispatch is handled inside the
    // loop below (executeDeskTools stays pure market/memory).
    // Outbound MCP schemas are discovered once per turn and stay deferred:
    // they are never initial tools and never part of the static prompt.
    let mcpToolDefs: DeskToolDefinition[] = [];
    if (nativeTools) {
        try {
            const mcpService = await import('../infrastructure/mcpClientService');
            // The quant-engine setting acts HERE: Turn 1, the catalogue and
            // load_tools below all read this list (the executor re-checks).
            mcpToolDefs = withQuantEngineSetting(
                await mcpService.getEnabledMcpToolDefinitions({ planMode }),
                getHarnessSettings().quantEngineEnabled,
            );
        } catch { /* a missing bridge or a dead server costs discovery, not the turn */ }
    }
    const mcpToolNames = mcpToolDefs.map(d => d.function.name);

    const seatName = mailboxSeat || '';
    const mailActive = Boolean(mailbox && seatName);
    // Chart-action tools ride the same extra-defs lane: offered only when
    // the caller owns a live canvas to draw on — AND only when the seat's own
    // allow-list names them. A caller that dispatches HALF the set (the Chat
    // surface presents a plan but has no canvas to draw on, no live mark and
    // no level-watch to arm) must not be handed the rest: an offered tool the
    // executor would have to refuse is the dead-affordance bug moved one layer
    // down into the prompt, where no test can see it.
    const chartDefs = executePanelTool
        ? CHART_ACTION_TOOL_DEFS
            .filter(d => seatAllows(allowedTools, d.function.name))
            .filter(d => !planMode || !isBlockedInPlanMode(d.function.name))
            // `inspect_chart_image` rides the chart-action lane but is offered
            // ONLY when the active model can actually see images AND a live
            // canvas capture is wired — zero schema noise otherwise.
            .filter(d => d.function.name !== 'inspect_chart_image'
                || shouldOfferChartImageTool(
                    config.selectedModel,
                    typeof captureChartPng === 'function',
                    config.modelOverrides?.[config.selectedModel],
                ))
        : [];
    const extraDefs = [
        ...chartDefs,
        ...(mailActive ? PANEL_MAIL_TOOLS : []),
    ];
    // A RESTRICTED seat is widened by the extra defs. A seat that holds 'all'
    // stays 'all' (adding a name to it would turn "every tool" into "only
    // these"), and a seat with no grant stays empty.
    const mergedAllowed = (mailActive || executePanelTool) && seatIsRestricted(allowedTools)
        ? [
            ...allowedTools,
            ...extraDefs.map(t => t.function.name),
            // Confirmed forged tools execute through their own executor —
            // their names are dynamic, so the static allow-list can't
            // list them. Keep them offered.
            ...confirmedForgedToolDefinitions().map(d => d.function.name),
        ]
        : allowedTools;
    // The mandate must describe THIS turn. `mergedAllowed` is exactly the set of
    // names the loop will honour (an allow-list filters the definitions; without
    // one, everything including the chart actions and the mailbox is offered),
    // so it is what the prose gets composed from — see `deskToolsMandateFor`.
    // A focused goal narrows the seat. The intersection is computed HERE, at
    // the one place both the prompt and the executor read, so the model is
    // never told about a tool the goal removed and the executor never grants
    // one. An empty goal policy means "the seat's list unchanged".
    const allToolNames = [
        ...DESK_TOOL_DEFINITIONS.map(d => d.function.name),
        ...confirmedForgedToolDefinitions().map(d => d.function.name),
        ...extraDefs.map(d => d.function.name),
        ...mcpToolNames,
    ].filter(n => !planMode || !isBlockedInPlanMode(n));
    const goalList = goalAllowedTools && goalAllowedTools.length > 0 ? goalAllowedTools : null;
    // A goal narrows; it never widens. `intersectGoalPolicy` owns that rule —
    // including why an empty intersection must NOT travel on as `[]`, which
    // every gate in this file reads as "nothing".
    const narrowed = goalList ? intersectGoalPolicy(allowedTools, goalList, allToolNames) : [];
    const rawEffectiveAllowed = goalList ? narrowed : mergedAllowed;
    const effectiveAllowed: SeatToolGrant | undefined = planMode
        ? (rawEffectiveAllowed === 'all'
            ? allToolNames
            : Array.isArray(rawEffectiveAllowed)
                ? rawEffectiveAllowed.filter(n => !isBlockedInPlanMode(n))
                : rawEffectiveAllowed)
        : rawEffectiveAllowed;
    // What the seat is TOLD it may call, which must be exactly what the
    // executor will grant: 'all' means the whole set, a list means that list,
    // and no grant means NOTHING is offered - the prompt must not advertise a
    // tool the executor would refuse.
    const offeredToolNames = goalList
        ? narrowed.filter(n => allToolNames.includes(n))
        : effectiveAllowed === 'all'
            ? allToolNames
            : Array.isArray(effectiveAllowed)
                ? effectiveAllowed.filter(n => allToolNames.includes(n))
                : [];
    // The catalogue must name exactly what the loop defers: the SAME
    // profile-specific Turn-1 sets runDeskToolLoop offers.
    const catalogueProfile = resolveEffectivePromptProfile(config);
    const catalogueTurnOneMcp = seatAllowsMcp(effectiveAllowed) ? turnOneMcpToolNamesFor(catalogueProfile, mcpToolNames) : [];
    const loadableDeskToolNames = loadableDeskToolNamesFor(nativeTools, effectiveAllowed, planMode, mcpToolNames, [...initialDeskToolNamesFor(catalogueProfile), ...catalogueTurnOneMcp]);
    const catalogueChartInitial = initialChartActionNamesFor(catalogueProfile);
    const loadableChartNames = loadableDeskToolNames.length > 0 && nativeTools
        ? extraDefs
            .map(d => d.function.name)
            .filter(name => CHART_ACTION_TOOL_DEFS.some(c => c.function.name === name)
                && !catalogueChartInitial.has(name)
                && (!planMode || !isBlockedInPlanMode(name)))
        : [];
    const catalogueNames = [...loadableDeskToolNames, ...loadableChartNames];
    const toolCatalogue = catalogueNames.length > 0 ? buildDeskToolCatalogue(catalogueNames, mcpToolDefs) : undefined;
    const enriched = withDeskToolsSystemPrompt(outbound, nativeTools, offeredToolNames, toolCatalogue);
    // Discoverability: the capability block rides EVERY seat turn so models
    // learn they can DM; the inbox notice (unread count + read first)
    // appends only when mail is actually waiting.
    const appendSystemNotice = mailActive
        ? [
            '**FLOOR MESSAGING:** you can direct-message other seats with the send_message tool '
            + '(one recipient per message — use their exact seat name). '
            + 'Read waiting messages with read_message before speaking when told you have unread mail.',
            mailbox?.inboxNotice(seatName) || '',
        ].filter(Boolean).join('\n\n')
        : '';

    // Quiet until a real tool runs — a status banner via onReasoning made
    // empty-stream paths look non-empty and polluted Thinking cards.
    // LIVE PATH (native tools): every loop round streams through the
    // queue below, so the answer renders progressively in the chat while
    // tool rounds run — instead of appearing all at once after the loop.
    // Non-native formats keep the collect-then-stream shape (their wire
    // protocol needs the full text before tool tags can be parsed).
    const pending: Array<{ gen: number; text: string }> = [];
    let wake: (() => void) | null = null;
    let loopSettled = false;
    let streamedLive = false;
    // A self-heal wipe fired mid-stream. Already-yielded markup can still be
    // applied by the consumer AFTER the wipe (async apply), so the loop end
    // below re-wipes and re-yields the authoritative text when this is set.
    let wipedLive = false;
    // Paint generation: every self-heal wipe bumps it, and the drain below
    // drops anything queued-but-unpainted from the discarded attempt — else a
    // stale delta lands in the bubble AFTER the wipe (and after the repaint).
    let streamGen = 0;
    let roundStreamed = false;
    const onTextDelta = (delta: string): void => {
        streamedLive = true;
        roundStreamed = true;
        pending.push({ gen: streamGen, text: delta });
        wake?.();
        wake = null;
    };
    const onLoopReset = (): void => {
        streamGen += 1;
        if (roundStreamed) {
            wipedLive = true;
            roundStreamed = false;
        }
        onStreamReset?.();
    };
    const settle = (): void => {
        loopSettled = true;
        wake?.();
        wake = null;
    };
    // One token per turn. A concurrent dock/Chat turn gets its own, so neither
    // a read nor the end-of-run clear can touch the other's spilled payloads.
    const artifactOwner = `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const loopPromise = runDeskToolLoop({
        artifactOwner,
        config,
        messages: enriched,
        sendTurn: sendChatTurn,
        streamTurn: streamChatRequest,
        onTextDelta,
        onToken,
        onStreamReset: onLoopReset,
        options: chatOptions,
        defaultSymbol,
        sessionId: options?.sessionId ?? null,
        chartInterval,
        chartLevels,
        chartDrawings,
        liveMarkPrice,
        formingCandle,
        getLiveMarkPrice,
        getFormingCandle,
        getChartSnapshot,
        nativeTools,
        allowedTools: effectiveAllowed,
        memoryEnabled,
        memoryRecipe,
        lastUserMessage: optsLastUserMessage,
        trades,
        takeSteering: options?.takeSteering,
        onSteered: options?.onSteered,
        requireFirstToolRound,
        planMode,
        initialViewedSkills: options?.initialViewedSkills,
        turnIntentKey: options?.turnIntentKey,
        extraToolDefs: extraDefs,
        mcpToolDefs,
        executeExtraTool: async call => {
            // Panel-owned chart actions first (draw/levels/clear) — they
            // touch the live canvas and must not reach the market executor.
            if (executePanelTool) {
                const panelResult = await executePanelTool(call);
                if (panelResult) return panelResult;
            }
            if (!mailbox) return null;
            const name = call.name;
            const args = call.arguments || {};
            if (name === 'send_message') {
                // Deliver; the result text doubles as the model-visible receipt.
                const receipt = mailbox.send(seatName, mailboxRound ?? 0, {
                    to: args.to,
                    message: args.message,
                });
                const ok = !receipt.startsWith('send_message failed');
                if (ok) {
                    const toLabel = String(args.to ?? '').trim().replace(/^@/, '');
                    onMailSent?.({ from: seatName, to: toLabel, text: String(args.message ?? ''), round: mailboxRound ?? 0 });
                }
                return { toolCallId: call.id, name, ok, content: receipt };
            }
            if (name === 'read_message') {
                return { toolCallId: call.id, name, ok: true, content: mailbox.read(seatName) };
            }
            return null;
        },
        // Inbox + capability notice rides AFTER any desk-tools block so it is
        // always the most recent instruction the seat reads before its turn.
        appendSystemNotice,
        onToolAction,
        onToolCall,
        onToolStart,
        onToolEnd,
        onToolPayload,
        speaker: seatName,
        onToolEvent: line => {
            onToolEvent?.(line);
            options?.onReasoning?.(`\n[Desk tools] ${line}\n`);
        },
        onToolProgress,
    });
    loopPromise.then(settle, settle);

    // Drain streamed deltas as they arrive; stop when the loop settles.
    // Stale generations (queued before a self-heal wipe) are dropped, never
    // painted — the wipe already cleared them from the bubble.
    for (;;) {
        if (pending.length > 0) {
            const next = pending.shift()!;
            if (next.gen === streamGen) yield next.text;
            continue;
        }
        if (loopSettled) break;
        await new Promise<void>(resolve => { wake = resolve; });
    }
    // Release this turn's spilled payloads once the loop settles. Scoped to
    // `artifactOwner` so a concurrent turn's artifacts survive.
    void loopPromise.finally(() => clearToolArtifacts(artifactOwner)).catch(() => { /* `loop` below rethrows the real error */ });
    const loop = await loopPromise; // propagates the loop's error, if any
    options?.onLoopMeta?.({ recoveredFromTruncation: !!loop.recoveredFromTruncation, steered: !!loop.steered, microCompactChars: loop.microCompactChars });

    if (loop.usedTools.length === 0 && loop.finalText.trim() && !streamedLive) {
        yield loop.finalText;
        return;
    }

    // A clean in-loop answer (last round had no tool calls) already streamed
    // to the user — running the continuation here would answer TWICE.
    // EXCEPTION: a wipe fired mid-stream. Already-yielded markup can be
    // applied by the consumer AFTER the wipe (async apply), so re-wipe and
    // yield the authoritative cleaned text — otherwise residue stands as (or
    // in front of) the answer. Untouched when nothing was ever wiped, so
    // clean turns never flicker.
    if (streamedLive && !loop.endedWithToolCalls) {
        // Gated on an observing consumer (one that clears its bubble on
        // wipes): without the wipe channel the re-yield would DUPLICATE the
        // answer instead of replacing residue.
        if (onStreamReset && (loop.repaintFinal || wipedLive) && loop.finalText.trim()) {
            onStreamReset?.();
            yield loop.finalText;
        }
        return;
    }

    // Tool rounds ran and a continuation follows. When a wipe fired, its
    // text-protocol tags may have been applied after the wipe — clear once
    // more so the continuation paints onto a clean bubble.
    if (wipedLive) onStreamReset?.();

    const finalMessages = [...loop.messages];
    if (loop.usedTools.length > 0) {
        finalMessages.push({
            role: 'user',
            content: harnessTurn(afterToolsNudge
                || 'Tool results are above. Continue your Floor turn now from the findings. No JSON, no tool tags.'),
        });
    }
    // The turn produced NOTHING: no tool ran and not one word came back. The
    // continuation is the last thing that can answer, so it must not go out at
    // the thinking tier that just failed, and it must be told to write prose
    // instead of trying another lookup. This is the trader-facing half of the
    // fix: without it the turn ends empty and the only thing the row says is
    // that the provider stopped early.
    const producedNothing = !loop.finalText.trim() && loop.usedTools.length === 0;
    if (producedNothing) {
        finalMessages.push({
            role: 'user',
            content: harnessTurn('Answer in prose now. Do not call a tool and do not re-reason: '
                + 'write what you already have, and say plainly what you did not look up.'),
        });
    }
    const continuationOptions = producedNothing
        ? { ...chatOptions, reasoningEffort: stepEffortDown(chatOptions.reasoningEffort ?? 'high') }
        : chatOptions;
    if (options?.signal?.aborted) {
        const abort = new Error('The turn was stopped.');
        abort.name = 'AbortError';
        throw abort;
    }
    // The continuation is the biggest request of the turn — every payload the
    // rounds collected PLUS the answer's own output budget — and it is the one
    // the trader is waiting for. Fit it here rather than let it arrive as a
    // truncated answer with a "provider stopped early" line and no reply.
    const compactedFinal = compactOutbound(config, finalMessages, continuationOptions.maxTokens, line => onToolEvent?.(line));
    // The continuation is a fresh request built from the loop's full history;
    // the same carry-over keeps a procedure the seat read from disappearing at
    // the turn's most important request.
    const finalCarry = loop.loadedSkills
        ? carryOverSkillBodies(compactedFinal.messages, loop.loadedSkills, {
            windowTokens: compactedFinal.windowTokens,
            ceilingTokens: compactedFinal.ceilingTokens,
            afterTokens: compactedFinal.afterTokens,
        })
        : null;
    for await (const delta of streamChatRequest(
        config,
        finalCarry ? finalCarry.messages : compactedFinal.messages,
        { ...continuationOptions, maxTokens: compactedFinal.maxTokens },
    )) {
        onToken?.(delta);
        yield delta;
    }
}
