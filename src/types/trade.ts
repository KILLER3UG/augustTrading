// Trade logging, conversation, and dashboard types

import { TradeOutcome } from './enums';
import { TradeAnalysis } from './analysis';
import { Message, DebateTurn, PatternMemoryGateView } from './message';
import { RootCauseClass } from './learning';
import type { PaperEntryContext, TradeIndicatorSnapshot, TradeOutcomeAttribution } from './paper';
export type { PaperEntryContext, TradeIndicatorSnapshot, TradeOutcomeAttribution };

/**
 * How much better the trade did than holding BTC (or ETH, for ETH pairs) over the same time. If the prices couldn't be
 * fetched, `alphaPct` is NaN and `unavailableReason` says why.
 */
export interface BenchmarkAlpha {
  benchmarkSymbol: string;
  /** Benchmark buy-and-hold return over the window, percent. */
  benchmarkPct: number;
  /** The trade's unleveraged direction-adjusted move, percent. */
  tradePct: number;
  /** tradePct − benchmarkPct (NaN when unavailable). */
  alphaPct: number;
  /** Entry→exit window in ms. */
  windowMs: number;
  unavailableReason?: string;
}

/**
 * Where the row came from. An `imported` trade is the trader's history and must never confirm a playbook. Missing means
 * `manual`.
 */
export type TradeSource = 'manual' | 'imported' | 'imported_csv' | 'signal';

/**
 * What was measured when the trade ended. It keeps what was known at the entry (`planAsLogged`, `regimeAtEntry`,
 * `contextAtEntry`) apart from what only showed later, so that a review doesn't turn hindsight into a rule. A missing
 * field was not measured; it is not zero.
 */
export interface TradeResolutionRecord {
  /** Whether the executed trade matched the published plan. */
  planAsLogged?: boolean;
  /** Worst adverse move while open, in leveraged percent. */
  maePercent?: number;
  /** Best favorable move while open, in leveraged percent. */
  mfePercent?: number;
  /** Adverse move expressed in R (maePercent / stop distance). */
  maeR?: number;
  /** Favorable move expressed in R (mfePercent / stop distance). */
  mfeR?: number;
  /** Wall-clock time from decision to resolution, ms. */
  timeToResolutionMs?: number;
  /** Human form of `timeToResolutionMs` (e.g. "3h 12m"). */
  timeToResolution?: string;
  /** Stop was touched but price reversed to the target before resolution. */
  slHitThenReversedToTp?: boolean;
  /** Regime the trader could see when the plan was made. */
  regimeAtEntry?: string;
  /** Compact, knowable-at-entry context snapshot. */
  contextAtEntry?: string;
}

export interface LoggedTrade {
  id: string;
  /** Whose trade this is, set when the Trade Log lists several profiles. */
  profileUsername?: string;
  /** Where the trade came from. A missing value counts as 'manual' (see `normalizeTradeSource`). */
  source?: TradeSource;
  /** The public venue an imported fill came from (CSV import only). */
  venue?: string;
  analysis: TradeAnalysis;
  /** Pattern-memory gate outcome at analysis time (journal badge). */
  patternMemoryGate?: PatternMemoryGateView;
  /** Only old rows have these two. Nothing writes them. */
  promptVersion?: string;
  promptLane?: 'live' | 'control';
  /** The run (runStats.runId) that gave the verdict. It finds the exact skills that run was shown. Old rows
   *  don't have it. */
  sourceRunId?: string;
  tradeType?: 'scalp' | 'swing';  // Denormalized for filtering/stats
  outcome: TradeOutcome;
  /** When the row was written. The result can be known earlier or later, see `outcomeResolvedAt`. */
  timestamp: string;
  /** When the trade was decided, which can be days before the row was written. Read it through `decidedAtOf()`. */
  decidedAt?: string;
  /**
   * The id of the plan this trade came from (`Message.planId`, minted by the
   * dock's `present_trade` and shared with the level-watch). Absent on rows
   * logged before stage 3 and on trades the trader logged by hand.
   */
  planId?: string;
  /** When the result became known. */
  outcomeResolvedAt?: string;
  /** Who set the result. An automatic mistake must not look like the trader's own. */
  resolutionSource?: 'autopilot' | 'manual' | 'correction' | 'tracker';
  /** On a correction: the outcome this row carried before the trader changed it. */
  correctedFrom?: TradeOutcome;
  /** On a correction: when the trader changed it. */
  correctedAt?: string;
  leverage?: number;
  postMortem?: string;
  postMortemCreatedAt?: string; // Timestamp for post-mortem analysis
  postMortemImages?: string[]; // To store screenshots from the post-mortem upload
  /** Reviews by provider name. Notes taken from them are credited to that provider. */
  postMortemByProvider?: Record<string, string>;
  /** The model that wrote `postMortem`. Without it the trader wrote the note. The journal shows this next to the text. */
  postMortemModel?: string;
  /**
   * Forensic class from the post-mortem blame split. Execution and macro
   * shocks must not become technical playbook rules.
   */
  rootCauseClass?: RootCauseClass;
  correctedEntry?: string;
  correctedStopLoss?: string;
  correctedTakeProfit?: string;
  investmentAmount?: number;
  pnlAmount?: number;
  /**
   * Profit in percent with leverage (+200 = +200%), when the amount in dollars isn't known. Never write it into
   * `pnlAmount`.
   */
  pnlPercent?: number;
  /**
   * Benchmark-relative alpha (skill vs tide) settled when the outcome was
   * verified against real candles. Absent on trades logged before this
   * feature, or where the benchmark fetch was unavailable.
   */
  benchmark?: BenchmarkAlpha;
  marketSnapshot?: unknown; // Stored market context for algorithmic recalculation
  // By provider id
  modelsUsed?: Record<string, string>;       // providerId → model id
  thoughtProcesses?: Record<string, string>; // providerId → thought process text
  // Older rows only
  geminiModelUsed?: string;
  deepseekModelUsed?: string;
  zhipuModelUsed?: string;
  groqModelUsed?: string;
  groqNewModelUsed?: string;
  groqAlt2ModelUsed?: string;
  openrouterModelUsed?: string;

  ocrModelUsed?: string;
  moderatorProvider?: string;  // ProviderConfig id (historical values like 'gemini' remain valid strings)
  moderatorModel?: string;

  // The full debate, kept for training data and later review.
  debateTurns?: DebateTurn[];

  // Mode Tracking
  /**
   * Indicates if this trade hit the 150% extended SL zone.
   * true = hit 150% zone (REAL LOSS in live trading)
   * undefined/false = normal SL behavior
   */
  extendedSLZoneBreach?: boolean;
  /** The market at the time of the trade. Missing means nobody looked, so skip the row and don't assume 'ranging'. */
  marketRegime?: 'trending' | 'ranging' | 'volatile' | 'compression';
  /**
   * Where `marketRegime` came from: the live market data, the day's record of this coin, or the text of the analysis.
   * The last two are weaker.
   */
  marketRegimeSource?: 'snapshot' | 'ledger' | 'analysis';
  /**
   * Post-mortem insight quality scores per provider (0-100).
   * Used to track which models provide actionable post-mortem insights.
   */
  postMortemProviderScores?: Record<string, number>;
  /**
   * SL Optimization Data - tracks stop loss behavior for optimization.
   * Populated when trade outcome is recorded with price data.
   */
  slOptimizationData?: {
    slWasTouched: boolean;             // Did price touch original SL?
    extendedZoneBreached: boolean;     // Exceeded 150% zone?
    missedWinDueToTightSL: boolean;    // Would have won with wider SL?
    /**
     * From the entry and the prices that were hit, not from candles. `LoggedTrade.maxAdverseExcursion` is the measured
     * one.
     */
    maxAdverseExcursion: number;       // Max price movement against position (%)
    minSlDistanceNeeded?: number;      // If missed win, what SL % would have saved it
    atrMultiplierUsed: number;         // ATR multiplier of original SL
  };
  /**
   * Indices of which entry points were actually triggered/filled.
   * When trade has multiple entries, tracks which one(s) the user confirmed were hit.
   * Example: [0] = Entry 1 only, [1] = Entry 2 only, [0, 1] = Both entries filled.
   */
  triggeredEntryIndices?: number[];

  // Journal fields for discipline
  /** What went wrong, in the trader's own taxonomy. Drives the mistake-cost table. */
  mistakeTags?: ('failed_thesis' | 'boredom' | 'overtrading' | 'greed' | 'revenge' | 'moved_stop' | 'early_entry' | 'late_exit')[];
  /** Self-rated state at entry (quick-tap at capture time). */
  emotionalState?: 'calm' | 'confident' | 'anxious' | 'frustrated' | 'tilted' | 'fomo';
  /** Did the executed trade match the published plan? Drives the adherence split. */
  followedPlan?: boolean;
  /** What deviated, when followedPlan is false. */
  planDeviationNote?: string;
  /** Result in R from entry, stop and profit, worked out when the row is written. */
  rMultiple?: number;
  /**
   * Result in R from prices only. Unlike `rMultiple` it never mixes percent with and without leverage, so only this one
   * may be added up.
   */
  realizedR?: number;
  /**
   * Who measured `realizedR` and the best and worst move. The first one stays, because another may have used other
   * candles.
   */
  rSource?: 'autopilot' | 'postMortem' | 'tracker';
  excursionSource?: 'autopilot' | 'postMortem' | 'tracker';
  /**
   * The fees of entry and exit in R (`utils/netRiskReward`). Missing when the stop distance is unknown, and
   * `costUnknown` says so.
   */
  costR?: number;
  /** `realizedR` minus `costR`. Use this one to judge a strategy. */
  netR?: number;
  /** Always `false`: only fees are counted, not slippage. */
  slippageModeled?: false;
  /** Why the cost could not be computed. Absent when it was. */
  costUnknown?: 'stop-distance' | 'fee' | 'gross-r';
  /**
   * The risk the app suggests in dollars: account × risk percent × ticket share, with the exchange's leverage limit.
   * Missing when no account size is set.
   */
  suggestedRiskUsd?: number;
  /** The notional that suggested risk implies, in dollars. Absent with the risk. */
  suggestedNotionalUsd?: number;
  /** Why the suggested size is what it is. Present with every suggestion. */
  suggestedSizeReason?: string;
  /**
   * The risk in dollars the model named, kept apart from the app's own. Missing when it named none; that doesn't mean
   * it agreed.
   */
  modelStatedRiskUsd?: number;
  /**
   * The NOTIONAL in dollars the MODEL stated, when it stated one. A
   * different quantity from the risk above, and kept apart from it for the
   * same reason.
   */
  modelStatedNotionalUsd?: number;
  /** Worst move against the position while it was open, as leveraged percent. Candle-exact; distinct from the approximate `slOptimizationData.maxAdverseExcursion`. */
  maxAdverseExcursion?: number;
  /** Best price the trade offered before exit, as leveraged percent (MFE). With pnlPercent it yields capture efficiency. Candle-exact over the live window. */
  maxFavorableExcursion?: number;
  /** Why the trader passed on this trade. */
  skipReason?: string;
  /** Pre-trade checklist at log time: every item with whether it was ticked,
   *  plus the counts. The item is the lesson; the count alone could not say
   *  which guard got skipped. */
  checklistCompleted?: import('../utils/checklist').ChecklistResult;
  /** Pre-read capture: the user's committed prior call from
   *  BEFORE the verdict reveal, copied from the source message at log time.
   *  Feeds the journal's user-prior vs verdict vs outcome calibration row. */
  userPriorCall?: import('./message').UserPriorCall;
  /**
   * Structured measure of how this trade resolved, captured at settlement.
   * Keeps knowable-at-entry facts apart from post-resolution excursions so
   * the review loop cannot turn hindsight into a rule. Absent on legacy rows.
   */
  resolutionRecord?: TradeResolutionRecord;
  /** Paper execution lane (Phase 6): true when this trade is a simulated paper
   *  fill over live market prices rather than a real execution. Simulated rows
   *  are excluded from real performance stats by default. */
  simulated?: boolean;
  /** Explicit fee/spread/slippage/gap-open fill assumptions stamped on paper trades. */
  fillAssumptions?: import('./analysis').PaperFillAssumptions;
  /** Paper-broker settlement detail (Pass 3). One row per broker position:
   *  `paper` holds the combined receipt, `paperExits` each chronological slice,
   *  and `paperStillOpen` stays true while a partial TP leaves qty open. */
  paper?: PaperTradeRecord;
  paperExits?: PaperTradeRecord[];
  paperStillOpen?: boolean;
  /** The same for a trade read from an exchange: `pnlAmount` is its result so far. */
  exchangeStillOpen?: boolean;
  exchangeTradeId?: string; // The position on the exchange. An August order gets it from the first sync that finds its result.
  exchangeEntryOrderIds?: string[]; // The orders that opened that position, when the exchange says.
  indicatorsAtEntry?: TradeIndicatorSnapshot;
  indicatorsAtExit?: TradeIndicatorSnapshot;
}

/** What the paper account settled for this trade, unchanged. */
export interface PaperTradeRecord {
  positionId: string;
  side: 'long' | 'short';
  qty: number;
  entryPrice: number;
  exitPrice: number;
  /** Qty closed by THIS slice (legacy rows without it default to `qty`). */
  closedQty?: number;
  grossPnlUsd: number;
  feesUsd: number;
  fundingPaidUsd: number;
  netPnlUsd: number;
  rMultiple: number;
  exitReason: 'sl' | 'tp' | 'manual_close' | 'liquidation';
  stopLoss?: number;
  takeProfits?: number[];
  openedAt: number;
  closedAt: number;
  /** Observed price extremes while the position was open (tick-tracked). */
  highPrice?: number;
  lowPrice?: number;
  entryContext?: PaperEntryContext;
  indicatorsAtExit?: TradeIndicatorSnapshot;
  skillSlug?: string;
  thesis?: string;
}

export interface StrategySearchResult {
  name: string;
  description: string;
  rationale?: string;
  backtestData?: string;
  pitfalls?: string;
  implementationSteps?: string[];
}

/** Tags the trader picks when writing a trade down, all optional. */
export interface CaptureJournalTags {
  mistakeTags?: LoggedTrade['mistakeTags'];
  emotionalState?: LoggedTrade['emotionalState'];
  followedPlan?: boolean;
  planDeviationNote?: string;
  /** Pre-trade checklist completion: items checked / items shown. */
  checklistCompleted?: import('../utils/checklist').ChecklistResult;
  skipReason?: string;
}

export interface TradeSummary {
  id: string; // Corresponds to the LoggedTrade ID
  summaryText: string;
  timestamp: string;
}

/**
 * Who named a conversation. A name from the trader ('user') is never replaced.
 * - 'default': the placeholder of a new row
 * - 'message': the first line of the first message; also meant when the field is missing
 * - 'model': written by the background model
 */
export type SessionTitleSource = 'default' | 'message' | 'model' | 'user';

export interface Conversation {
  id: string;
  timestamp: number;
  title?: string;
  /** Who named this conversation (see {@link SessionTitleSource}). Absent ⇒
   *  `'message'`. A manual rename stamps `'user'`, which the model-title path
   *  refuses to overwrite. */
  titleSource?: SessionTitleSource;
  messages: Message[];
  /** Turns a revert took off, the oldest first, each with the id of the message it followed. They can be brought back. */
  parked?: import('../utils/messageVersions').ParkedTail<Message>[];
  threadSummary?: string; // Layer 2: Compressed Conversation Summary
  ocrModel: string;              // Vision/OCR model id (from the vision provider's models)
  moderatorProviderId: string;   // ProviderConfig id of the debate moderator
  moderatorModel: string;        // Moderator model id
  leverage: number;
}
