// Trade analysis types


export interface MarketConditions {
  pattern: string;
  candleBehavior: string;
  timeframeAlignment: string;
  rsi: string;
  macd: string;
  sentiment: string;
  prices?: Record<string, string>; // Per timeframe
  // From the market snapshot at the decision. The journal row is the only place they are kept. Null means not measured;
  // older rows don't have them.
  atr?: string | null;
  prevDayRange?: string | null;
  sessionVwap?: string | null;
}

export interface EntryPoint {
  description: string;
  price: string;
}

export interface TakeProfitTarget {
  price: string;
  percentage?: string;
  originalPercentage?: string;
}

export interface PatternDetail {
  name: string;
  timeframe: string;
  type: 'Bullish' | 'Bearish' | 'Neutral';
  confidence?: string;
  description?: string;
}

export interface KeyLevels {
  support: string[];
  resistance: string[];
}

/**
 * How the trade check judged a plan. `unavailable` means it couldn't run (no market data, or stopped). Such a plan can
 * only be logged after an extra confirmation, and its confidence limit is never 0, which would make it look worthless.
 * The type is here because the journal stores it.
 */
export interface ProposalGate {
    status: 'evaluated' | 'unavailable';
    /** 0-1 when evaluated; 1 (binds nothing) when unavailable. */
    confidenceCap: number;
    /** The reason, for the receipt and the row's warnings. */
    reason: string;
    /** When the scan answered. A stamp older than the staleness window is
     *  re-run at log time, so a plan opened from yesterday's session is not
     *  logged against a number the market left behind. */
    stampedAt: string;
    /**
     * Set when the plan must not be logged: the levels are on the wrong side for the direction, or the expected profit
     * is at or below the trader's minimum. The first reason wins when both apply.
     */
    refusal?: string;
    /** The refused net expectancy, in R. */
    netEdgeR?: number;
    /** The trader's floor the number was compared against, in R. */
    minEdgeThresholdR?: number;
    /**
     * Remarks on the shape of the plan (`planShapeWarnings`): profit against risk, or a stop closer than 1 ATR, wider
     * than 3 ATR or more than 5% away. They never refuse a plan, because the stop is the trader's decision. A plan that
     * can't be measured is `unavailable`.
     */
    warnings?: string[];
}

export interface TradeAnalysis {
  coinName?: string;
  direction: 'Long' | 'Short' | 'Neutral';
  tradeType?: 'scalp' | 'swing';
  tradeTypeManualOverride?: boolean;  // The trader chose the type
  confidence: 'High' | 'Medium' | 'Low' | 'Avoid';
  probability: number;
  grade?: 'A' | 'B' | 'C' | 'D' | 'F';
  strategy: string;
  /** Such as "breakout". Only older trades have one. */
  strategyFamily?: string;
  activeStrategies: string[];
  entryPoints: EntryPoint[];
  stopLoss: string;
  stopLossPercentage?: string;
  originalStopLossPercentage?: string;
  takeProfit: TakeProfitTarget[];
  /**
   * The model put the stop or targets on the wrong side, and the app moved them. The result must not count for the
   * model, because it never proposed this plan.
   */
  levelsCorrected?: boolean;
  /** What was moved, one line per level. */
  levelFixes?: string[];
  marketConditions: MarketConditions;
  historicalCorrelation: string;
  createdAt?: string;
  rrRatio?: number;
  detectedPatternFamily?: string;
  /**
   * The playbook that found the setup, from `present_trade`. Rows without one don't count in the statistics per
   * playbook.
   */
  playbookId?: string;
  detectedPatterns?: PatternDetail[];
  keyLevels?: KeyLevels;
  isUpdate?: boolean;
  updateInterval?: string; // Since the first setup, such as "2h 15m"
  validationWarnings?: string[];
  originalConfidence?: 'High' | 'Medium' | 'Low' | 'Avoid'; // Before August lowered it
  /**
   * The answer couldn't be trusted: no analyst agreed, the levels had no source, or the plan couldn't be read.
   * `direction` is 'Neutral' then, but it isn't an opinion and must not be graded.
   */
  verdictReview?: {
    reason: 'uncited' | 'ungrounded' | 'incomplete-plan' | 'truncated-plan';
  /** The direction before it was overruled. */
    from?: 'Long' | 'Short';
  };
  entryTimingScore?: {
    score: number;
    timingQuality: string;
    suggestedEntry?: {
      price: number;
      reason: string;
    } | null;
  };
  validityDurationMinutes?: number; // From createdAt
  /** The chart's timeframe. A setup that isn't filled ends after 24 candles of it (`entryWindowEndsAt`). */
  chartInterval?: string;
  /**
   * Why the risk rules refused the trade after the verdict: the check blocked it, earlier patterns speak against it, or
   * the stop or target is missing.
   */
  riskVeto?: string;
  /** How the check judged a plan from `present_trade`. */
  gate?: ProposalGate;
  gateResult?: {
    passed: boolean;
    confidenceCap: number;
    penalties: {
      dataIntegrity: number;
      patternMemory: number;
      htfConflict: number;
      volumeContext: number;
      rawTotal: number;
      effectiveTotal: number;
    };
    familyBias: {
      A: number;
      B: number;
      C: number;
      Omega: number;
      reasoning: string[];
    };
    suggestedDirection?: 'Long' | 'Short' | 'Neutral';
    warnings: string[];
    insights: string[];
  };
  /** The market at that time, a HybridDataPacket. Types may not import services, so it is `unknown` here. */
  marketSnapshot?: unknown;
  /** What the plan claims, with the sources, or a note that there are none. */
  evidence?: EvidenceClaim[];
  /** Where the entry, stop and targets come from. */
  levelCitations?: LevelCitation[];
  /** What would prove the setup wrong. */
  invalidationCriteria?: InvalidationCriterion[];
  /**
   * What each analyst said (direction, levels, confidence) and how far they were apart. The app works this out, not a
   * model.
   */
  analystConsensus?: AnalystConsensus;
  positionSize?: {
    line: string;
    riskUsd: number;
    fraction: number;
    label: 'full' | 'half' | 'none';
    /** Every step that led to the size, with its reason. Empty when nothing was reduced. */
    adjustments?: Array<{
      type: 'neutral' | 'risk-veto' | 'skill-veto' | 'gate-cap' | 'downgrade' | 'grade-tier' | 'equity';
      label: string;
      fractionEffect: number;
    }>;
  };
  /** What the session guard said at that time. */
  sessionGuard?: {
    level: 'clear' | 'notice' | 'warning' | 'standdown';
    summary: string;
  };
  /** Kelly advisory line (empty string when journal history is too thin). */
  kellyAdvisory?: string;
  /**
   * Funding rate over 8 hours at the time of the analysis; positive means longs pay. `null` means it couldn't be
   * fetched, which is not 0%.
   */
  fundingRate?: number | null;
  /** 1 for the first plan, one more for each change. The card shows the number and what changed (`planDiff`). */
  planVersion?: number;
  /** The message id of the plan this revision amends (undefined on v1). */
  amendsMessageId?: string;
  /** Human diff of what moved vs the prior version (empty when unchanged). */
  planDiff?: string;
  /** Paper execution lane (Phase 6): true when this setup/proposal is a
   *  simulated paper trade rather than a manually logged real execution. */
  simulated?: boolean;
  /** Explicit fee, spread, slippage, and gap-open fill assumptions applied to
   *  this paper trade. */
  fillAssumptions?: PaperFillAssumptions;
}

export interface PaperFillAssumptions {
  feeBps: number;
  spreadBps: number;
  slippageBps: number;
  gapFillMode: 'gap_open';
}

/**
 * A single evidence-bound claim attached to an analysis conclusion.
 * `state` distinguishes verified data from partial or missing data so the UI
 * can show provenance and the AI cannot paper over gaps with confidence.
 */
export interface EvidenceClaim {
  /** The conclusion or assertion being made. */
  claim: string;
  /** Data sources backing the claim (e.g. "Binance 1h OHLCV", "Chart 1 OCR", "RSI(14)"). */
  sources: string[];
  /** observed = directly verified; partial = some data; unobserved = data gap, inferred only. */
  state: 'observed' | 'partial' | 'unobserved';
  /** Optional note explaining partial/unobserved state. */
  note?: string;
}

/**
 * The source a model names for one level. `price` is what the model wrote, not what the chart draws, so levels are
 * matched by `label` (see services/trade/levelCitations.ts).
 */
export interface LevelCitation {
  /** The model's own name for the level ("Entry", "Stop Loss", "TP1"). */
  label: string;
  /** The price the model attached to that name, as a cleaned string. */
  price: string;
  /** The evidence source id being credited. */
  sourceId: string;
}

/**
 * A single falsification criterion from the analysis invalidation contract.
 * `level` stays a string (prices are cleaned strings throughout the app,
 * e.g. "94,500" or "4H close below 94,500").
 */
export interface InvalidationCriterion {
  /** The price level or threshold, e.g. "94,500" or "validity window expiry". */
  level: string;
  /** What must happen to falsify the setup, e.g. "4H close below this support". */
  condition: string;
  /** price = level breach; time = expiry; structure = market structure shift; signal = indicator/counter-signal. */
  category?: 'price' | 'time' | 'structure' | 'signal';
  /** Optional consequence/rationale, e.g. "bullish thesis dead, flip to neutral". */
  note?: string;
}

/** One analyst's structured call, extracted for the consensus breakdown. */
export interface AnalystConsensusEntry {
  /** The id of the provider. */
  providerId: string;
  /** Provider and model together. Two analysts can share a provider, so this is compared first. */
  thoughtsKey?: string;
  /** Display name, e.g. "Gemini 2.0 Pro (Technical)". */
  displayName: string;
  direction?: string;
  /** First entry price, cleaned string. */
  entry?: string;
  stopLoss?: string;
  /** First take-profit price, cleaned string. */
  takeProfit?: string;
  confidence?: string;
  probability?: number;
}

/** Persisted subset of the pre-debate divergence analysis. */
export interface ConsensusDivergence {
  /** 0-100: 0 = complete agreement, 100 = total disagreement. */
  score: number;
  isEchoChamber: boolean;
  divergenceType: 'none' | 'direction' | 'confidence' | 'entry' | 'multiple';
  details: string[];
}

/** Full consensus payload attached to the verdict analysis. */
export interface AnalystConsensus {
  entries: AnalystConsensusEntry[];
  divergence: ConsensusDivergence;
  /** Who the verdict tracked vs who dissented (app-computed). */
  citations?: ConsensusCitation[];
}

export interface ConsensusCitation {
  displayName: string;
  aligned: boolean;
  note: string;
}
