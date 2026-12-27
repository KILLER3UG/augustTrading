// Trade analysis types

import type { StrategyFamily } from './strategy';

export interface MarketConditions {
  pattern: string;
  candleBehavior: string;
  timeframeAlignment: string;
  rsi: string;
  macd: string;
  sentiment: string;
  prices?: Record<string, string>; // New field for timeframe-specific prices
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

// Devil's Advocate analysis - mandatory section for accuracy
export interface DevilsAdvocateData {
  bearCaseReasons: string[];       // 3 reasons why this trade could fail
  failureScenarios: string[];      // Specific failure scenarios
  crowdedTradeWarning: string | null;  // Funding rate / L/S ratio warning
  riskScore: number;               // 0-100, higher = riskier
}

// The case for a long and for a short, before one is chosen

/**
 * Definition of a single scenario (bullish or bearish)
 */
export interface ScenarioDefinition {
  trigger: string;           // e.g., "Break above 95500"
  confirmation: string;      // e.g., "4H candle close above level with volume"
  target: string;            // e.g., "97000"
  invalidation: string;      // e.g., "Close below 94500"
}

/**
 * Complete dual scenario analysis from the AI debate
 */
export interface DualScenarioAnalysis {
  bullish: ScenarioDefinition;
  bearish: ScenarioDefinition;
  selectedScenario: 'bullish' | 'bearish' | 'neutral';
  selectionReasoning: string;  // Why this scenario was chosen over the alternative
  confidenceInSelection: number; // 0-100, how confident in the selection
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
  tradeType?: 'scalp' | 'swing';  // Auto-detected or manually overridden
  tradeTypeManualOverride?: boolean;  // True if user manually set the trade type
  confidence: 'High' | 'Medium' | 'Low' | 'Avoid';
  probability: number;
  grade?: 'A' | 'B' | 'C' | 'D' | 'F'; // Trade setup grade (A=80-95%, B=70-79%, C=55-69%, D=40-54%, F=<40%)
  strategy: string;
  /** The strategy's family, from the model or else from keywords in `strategy`. Missing when neither says anything. */
  strategyFamily?: StrategyFamily;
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
  /** Human-readable repairs, one per mirrored/re-sorted level. */
  levelFixes?: string[];
  marketConditions: MarketConditions;
  historicalCorrelation: string;
  createdAt?: string; // Timestamp for when the analysis was generated
  rrRatio?: number;
  detectedPatternFamily?: string; // New field for Market Classification Family
  /**
   * The playbook that found the setup, from `present_trade`. Rows without one don't count in the statistics per
   * playbook.
   */
  playbookId?: string;
  detectedPatterns?: PatternDetail[]; // New: List of specific patterns
  keyLevels?: KeyLevels; // New: Support and Resistance Zones
  isUpdate?: boolean; // NEW: Flag to indicate if this is an updated setup
  updateInterval?: string; // NEW: Time duration string (e.g. "2h 15m") since original setup
  // Accuracy validation fields
  devilsAdvocate?: DevilsAdvocateData; // Devil's advocate analysis
  validationWarnings?: string[]; // Warnings from validation gate
  originalConfidence?: 'High' | 'Medium' | 'Low' | 'Avoid'; // Original confidence before validation adjustments
  /**
   * The answer couldn't be trusted: no analyst agreed, the levels had no source, or the plan couldn't be read.
   * `direction` is 'Neutral' then, but it isn't an opinion and must not be graded.
   */
  verdictReview?: {
    reason: 'uncited' | 'ungrounded' | 'incomplete-plan' | 'truncated-plan';
    /** The moderator's directional call before it was overridden. */
    from?: 'Long' | 'Short';
  };
  // Entry Timing Score (display only, calculated during validation)
  entryTimingScore?: {
    score: number;
    timingQuality: string;
    suggestedEntry?: {
      price: number;
      reason: string;
    } | null;
  };
  // Trade validity window - how long this setup remains valid from createdAt
  validityDurationMinutes?: number; // e.g., 330 = 5h 30m valid from analysis time
  /** The chart's timeframe. A setup that isn't filled ends after 24 candles of it (`entryWindowEndsAt`). */
  chartInterval?: string;
  /**
   * Why the risk rules refused the trade after the verdict: the check blocked it, earlier patterns speak against it, or
   * the stop or target is missing.
   */
  riskVeto?: string;
  /** Set only on a plan that reached the journal through `present_trade`: the
   *  scan that bounded it, or the honest record that no scan could. */
  gate?: ProposalGate;
  // Gate Keeper result - two-stage scan data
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
  // Dual Scenario Analysis - both bullish and bearish scenarios considered
  dualScenarioAnalysis?: DualScenarioAnalysis;
  // SL/TP Probability Estimation with Reasoning
  levelProbabilities?: LevelProbabilities;
  /**
   * Snapshot of market data at the time of analysis.
   * Type is HybridDataPacket (services/analysis/hybridPacket/types), but using 'unknown' to avoid strict circular dependency.
   */
  marketSnapshot?: unknown;
  /**
   * Evidence-bound claims (better-harness methodology): every key conclusion
   * must cite its data sources and mark gaps explicitly instead of guessing.
   */
  evidence?: EvidenceClaim[];
  /** Structured Entry/SL/TP cites (source ids). Preferred over free-text evidence match. */
  levelCitations?: LevelCitation[];
  /**
   * Invalidation contract: the concrete conditions that falsify this setup.
   * Formalizes the invalidation thesis the prompts already require, so the
   * UI can show exactly what kills the trade (price level, time, structure).
   */
  invalidationCriteria?: InvalidationCriterion[];
  /**
   * What each analyst said (direction, levels, confidence) and how far they were apart. The app works this out, not a
   * model.
   */
  analystConsensus?: AnalystConsensus;
  /**
   * First-class recommendation contract derived from the verdict (action,
   * risk boundary, invalidation, validity). App-computed for journal/watch.
   */
  recommendationContract?: RecommendationContract;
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
  /**
   * Session-guard verdict at analysis time (Batch 2): the deterministic
   * day-P&L / trade-count / streak state the moderator was told to weigh.
   */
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

/** Scoped action + falsification the journal and watch thread can enforce. */
export interface RecommendationContract {
  action: 'long' | 'short' | 'avoid' | 'wait';
  /** Stop / size boundary in plain language. */
  riskBoundary: string;
  invalidation: InvalidationCriterion[];
  validityMinutes?: number;
  thesis: string;
}

/**
 * Reasoning breakdown for probability estimation
 * Provides transparency into how SL/TP probabilities were calculated
 */
export interface ProbabilityReasoning {
  indicatorBasis: string;        // e.g., "RSI oversold at 28, MACD bullish crossover"
  volatilityFactor: string;      // e.g., "ATR 1.2% - normal volatility, no adjustment"
  patternMemoryInfluence: string; // e.g., "Similar Family C setups: 72% hit TP1"
  aiAdjustments: string;         // e.g., "Reduced TP2 probability due to major resistance"
}

/**
 * Individual probability estimation for a specific take-profit level
 */
export interface TPProbability {
  level: number;                 // e.g., 1 for TP1, 2 for TP2
  probability: number;           // 0-100
  reasoning: ProbabilityReasoning;
}

/**
 * Probability estimation for stop-loss and take-profit levels
 */
export interface LevelProbabilities {
  slProbability: number;         // 0-100, probability of hitting stop-loss
  slReasoning: ProbabilityReasoning; // Explicit reasoning for SL
  tpProbabilities: TPProbability[]; // Dynamic array supporting any number of TPs

  // Legacy fields for backward compatibility
  tp1Probability?: number;
  tp2Probability?: number;
  tp3Probability?: number;
  reasoning?: {
    sl: ProbabilityReasoning;
    tp1: ProbabilityReasoning;
    tp2?: ProbabilityReasoning;
    tp3?: ProbabilityReasoning;
  };
  calculationMode?: 'AI' | 'Algo'; // 'AI' = LLM Reasoning, 'Algo' = Deterministic
}
