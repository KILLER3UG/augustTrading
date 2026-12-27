/**
 * Checks and cleans what a model returns as a trade analysis. `SanitizedTradeAnalysisSchema` accepts untidy answers
 * (other words, "75%", an object where text belongs) and turns them into a valid analysis; `sanitizeTradeAnalysis` uses
 * it. `TradeAnalysisSchema` is the exact shape it should end in.
 */

import { z } from 'zod';
import { cleanPriceField, sanitizeJSONString } from '../utils/sanitizers';
import { classifyStrategyFamily } from '../utils/strategyFamily';
import { sanitizeLevelOrdering } from '../utils/levelOrder';
import { CONFIDENCE_LADDER } from '../utils/confidenceLadder';
import { parsePrice } from '../utils/parsePrice';
import { isRecord, oneOf, type UnknownRecord } from '../utils/isRecord';
import { STRATEGY_FAMILIES, normalizeStrategyFamily } from '../types/strategy';
import type { TradeAnalysis, MarketConditions, LevelProbabilities, ProbabilityReasoning } from '../types';

// Small parts

const EntryPointSchema = z.object({
  description: z.string(),
  price: z.string(),
});

const TakeProfitTargetSchema = z.object({
  price: z.string(),
  percentage: z.string().optional(),
  originalPercentage: z.string().optional(),
});

const MarketConditionsSchema = z.object({
  pattern: z.string(),
  candleBehavior: z.string(),
  timeframeAlignment: z.string(),
  rsi: z.string(),
  macd: z.string(),
  sentiment: z.string(),
  prices: z.record(z.string(), z.string()).optional(),
  // From the market snapshot, see MarketConditions. Older rows don't have them.
  atr: z.string().nullable().optional(),
  prevDayRange: z.string().nullable().optional(),
  sessionVwap: z.string().nullable().optional(),
});

const PatternDetailSchema = z.object({
  name: z.string(),
  timeframe: z.string(),
  type: z.enum(['Bullish', 'Bearish', 'Neutral']),
  confidence: z.string().optional(),
  description: z.string().optional(),
});

const KeyLevelsSchema = z.object({
  support: z.array(z.string()),
  resistance: z.array(z.string()),
});

// The case against the trade

const DevilsAdvocateSchema = z.object({
  bearCaseReasons: z.array(z.string()),
  failureScenarios: z.array(z.string()),
  crowdedTradeWarning: z.string().nullable(),
  riskScore: z.number().min(0).max(100),
});

// Two scenarios

const ScenarioDefinitionSchema = z.object({
  trigger: z.string(),
  confirmation: z.string(),
  target: z.string(),
  invalidation: z.string(),
});

const DualScenarioAnalysisSchema = z.object({
  bullish: ScenarioDefinitionSchema,
  bearish: ScenarioDefinitionSchema,
  selectedScenario: z.enum(['bullish', 'bearish', 'neutral']),
  selectionReasoning: z.string(),
  confidenceInSelection: z.number().min(0).max(100),
});

// Probability

const ProbabilityReasoningSchema = z.object({
  indicatorBasis: z.string(),
  volatilityFactor: z.string(),
  patternMemoryInfluence: z.string(),
  aiAdjustments: z.string(),
});

const TPProbabilitySchema = z.object({
  level: z.number(),
  probability: z.number().min(0).max(100),
  reasoning: ProbabilityReasoningSchema,
});

const LevelProbabilitiesSchema = z.object({
  slProbability: z.number().min(0).max(100),
  slReasoning: ProbabilityReasoningSchema,
  tpProbabilities: z.array(TPProbabilitySchema),
  // Legacy fields
  tp1Probability: z.number().optional(),
  tp2Probability: z.number().optional(),
  tp3Probability: z.number().optional(),
  reasoning: z.object({
    sl: ProbabilityReasoningSchema.optional(),
    tp1: ProbabilityReasoningSchema.optional(),
    tp2: ProbabilityReasoningSchema.optional(),
    tp3: ProbabilityReasoningSchema.optional(),
  }).optional(),
  calculationMode: z.enum(['AI', 'Algo']).optional(),
});

// Trade check

const GateResultSchema = z.object({
  passed: z.boolean(),
  confidenceCap: z.number(),
  penalties: z.object({
    dataIntegrity: z.number(),
    patternMemory: z.number(),
    htfConflict: z.number(),
    volumeContext: z.number(),
    rawTotal: z.number(),
    effectiveTotal: z.number(),
  }),
  familyBias: z.object({
    A: z.number(),
    B: z.number(),
    C: z.number(),
    Omega: z.number(),
    reasoning: z.array(z.string()),
  }),
  suggestedDirection: z.enum(['Long', 'Short', 'Neutral']).optional(),
  warnings: z.array(z.string()),
  insights: z.array(z.string()),
});

// Evidence, and what would prove the plan wrong

const EvidenceClaimSchema = z.object({
  claim: z.string(),
  sources: z.array(z.string()),
  state: z.enum(['observed', 'partial', 'unobserved']),
  note: z.string().optional(),
});

const InvalidationCriterionSchema = z.object({
  level: z.string(),
  condition: z.string(),
  category: z.enum(['price', 'time', 'structure', 'signal']).optional(),
  note: z.string().optional(),
});

// The whole analysis

export const TradeAnalysisSchema = z.object({
  coinName: z.string().optional(),
  direction: z.enum(['Long', 'Short', 'Neutral']),
  tradeType: z.enum(['scalp', 'swing']).optional(),
  tradeTypeManualOverride: z.boolean().optional(),
  confidence: z.enum(['High', 'Medium', 'Low', 'Avoid']),
  probability: z.number().min(0).max(100),
  grade: z.enum(['A', 'B', 'C', 'D', 'F']).optional(),
  strategy: z.string(),
  strategyFamily: z.enum(STRATEGY_FAMILIES).optional(),
  activeStrategies: z.array(z.string()).default([]),
  entryPoints: z.array(EntryPointSchema).min(1),
  stopLoss: z.string(),
  stopLossPercentage: z.string().optional(),
  originalStopLossPercentage: z.string().optional(),
  takeProfit: z.array(TakeProfitTargetSchema).min(1),
  marketConditions: MarketConditionsSchema,
  historicalCorrelation: z.string().default(''),
  createdAt: z.string().optional(),
  rrRatio: z.number().optional(),
  detectedPatternFamily: z.string().optional(),
  detectedPatterns: z.array(PatternDetailSchema).optional(),
  keyLevels: KeyLevelsSchema.optional(),
  isUpdate: z.boolean().optional(),
  updateInterval: z.string().optional(),
  devilsAdvocate: DevilsAdvocateSchema.optional(),
  validationWarnings: z.array(z.string()).optional(),
  originalConfidence: z.enum(['High', 'Medium', 'Low', 'Avoid']).optional(),
  verdictReview: z.object({
    reason: z.enum(['uncited', 'ungrounded', 'incomplete-plan', 'truncated-plan']),
    from: z.enum(['Long', 'Short']).optional(),
  }).optional(),
  entryTimingScore: z.object({
    score: z.number(),
    timingQuality: z.string(),
    suggestedEntry: z.object({
      price: z.number(),
      reason: z.string(),
    }).nullable().optional(),
  }).optional(),
  validityDurationMinutes: z.number().optional(),
  gateResult: GateResultSchema.optional(),
  dualScenarioAnalysis: DualScenarioAnalysisSchema.optional(),
  levelProbabilities: LevelProbabilitiesSchema.optional(),
  marketSnapshot: z.unknown().optional(),
  evidence: z.array(EvidenceClaimSchema).optional(),
  levelCitations: z.array(z.object({
    label: z.string(),
    price: z.string(),
    sourceId: z.string(),
  })).optional(),
  invalidationCriteria: z.array(InvalidationCriterionSchema).optional(),
  recommendationContract: z.any().optional(),
  // Notes from the cleaning, see SanitizerAuditFields below
  levelsCorrected: z.boolean().optional(),
  levelFixes: z.array(z.string()).optional(),
  probabilitySource: z.enum(['stated', 'inferred']).optional(),
});

/**
 * What the cleaning had to change or guess:
 * - `probabilitySource: 'inferred'`: the probability was made up from the confidence word (85/65/45/15), so it must not
 * count when the model's accuracy is measured.
 * - `levelsCorrected` and `levelFixes`: the stop or a target was on the wrong side of the entry and was moved.
 */
interface SanitizerAuditFields {
  levelsCorrected?: boolean;
  levelFixes?: string[];
  probabilitySource?: 'stated' | 'inferred';
}

type SanitizedTradeAnalysis = TradeAnalysis & SanitizerAuditFields;

// Cleaning untidy answers. The schema fixes the shape of single fields, applySemanticFixups the rules between fields.

/** ensureString semantics: null→'', string→sanitized, number/boolean→String,
 *  object→best-effort text extraction (AI often nests objects in string slots). */
const coerceToString = (val: unknown): string => {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return sanitizeJSONString(val);
  if (typeof val === 'number') return String(val);
  if (typeof val === 'boolean') return String(val);
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    const extracted = obj.text || obj.message || obj.description || obj.value || obj.price || obj.name;
    return typeof extracted === 'string' ? sanitizeJSONString(extracted) : JSON.stringify(val);
  }
  return String(val);
};

const coercedString = (fallback = ''): z.ZodType<string> =>
  z.any().optional().transform((val) => {
    const s = coerceToString(val);
    return s || fallback;
  });

const coercedStringArray = (): z.ZodType<string[]> =>
  z.any().optional().transform((val) =>
    Array.isArray(val) ? val.map(coerceToString).filter((s) => s.length > 0) : []
  );

/** Models write "HIGH", "High (85%)" or "MED". Without this, such an answer would become Medium. */
const normalizeConfidence = (s: string): 'High' | 'Medium' | 'Low' | 'Avoid' | undefined => {
  const lower = (s || '').toLowerCase().replace(/\(.*?\)/g, '').trim();
  if (lower.includes('avoid')) return 'Avoid';
  if (lower.includes('high')) return 'High';
  if (lower.includes('med')) return 'Medium';
  if (lower.includes('low')) return 'Low';
  return undefined;
};

/** The price can be inside an object: {value}, {level} or {price}. */
const cleanNestedPrice = (val: unknown): string => {
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    const extracted = obj.price ?? obj.value ?? obj.level ?? obj.text;
    return cleanPriceField(extracted);
  }
  return cleanPriceField(val);
};

/** Direction synonym mapping: bull/buy→Long, bear/sell→Short, else Neutral. */
const CoercedDirectionSchema = z.any().optional().transform((val): 'Long' | 'Short' | 'Neutral' => {
  const d = coerceToString(val).toLowerCase();
  if (d.includes('bull') || d === 'long' || d.includes('buy')) return 'Long';
  if (d.includes('bear') || d === 'short' || d.includes('sell')) return 'Short';
  return 'Neutral';
});

const CoercedEntryPointSchema = z.any().optional().transform((ep) => {
  if (typeof ep === 'string' || typeof ep === 'number') {
    return { price: cleanPriceField(String(ep)), description: '' };
  }
  const obj = (ep ?? {}) as Record<string, unknown>;
  return { price: cleanNestedPrice(obj.price), description: coerceToString(obj.description) };
});

const CoercedTakeProfitSchema = z.any().optional().transform((tp) => {
  if (typeof tp === 'string' || typeof tp === 'number') {
    return { price: cleanPriceField(String(tp)), percentage: '' };
  }
  const obj = (tp ?? {}) as Record<string, unknown>;
  return {
    price: cleanNestedPrice(obj.price),
    percentage: coerceToString(obj.percentage),
    originalPercentage: coerceToString(obj.originalPercentage),
  };
});

const CoercedPatternDetailSchema = z.any().optional().transform((p) => {
  const obj = (p ?? {}) as Record<string, unknown>;
  return {
    name: coerceToString(obj.name),
    timeframe: coerceToString(obj.timeframe),
    type: (['Bullish', 'Bearish', 'Neutral'].includes(obj.type as string) ? obj.type : 'Neutral') as 'Bullish' | 'Bearish' | 'Neutral',
    confidence: coerceToString(obj.confidence),
    description: coerceToString(obj.description),
  };
});

const DEFAULT_MARKET_CONDITIONS: MarketConditions = {
  pattern: 'N/A',
  candleBehavior: 'N/A',
  timeframeAlignment: 'N/A',
  rsi: 'N/A',
  macd: 'N/A',
  sentiment: 'N/A',
  prices: { '15m': 'N/A', '1h': 'N/A', '4h': 'N/A', '1d': 'N/A' },
  atr: null,
  prevDayRange: null,
  sessionVwap: null,
};

const CoercedMarketConditionsSchema = z.any().optional().transform((val): MarketConditions => {
  if (!val || typeof val !== 'object') return { ...DEFAULT_MARKET_CONDITIONS, prices: { ...DEFAULT_MARKET_CONDITIONS.prices } };
  const mc = val as Record<string, unknown>;
  const prices = mc.prices && typeof mc.prices === 'object'
    ? Object.fromEntries(Object.entries(mc.prices as Record<string, unknown>).map(([k, v]) => [k, coerceToString(v)]))
    : { ...DEFAULT_MARKET_CONDITIONS.prices };
  return {
    pattern: coerceToString(mc.pattern) || 'N/A',
    candleBehavior: coerceToString(mc.candleBehavior) || 'N/A',
    timeframeAlignment: coerceToString(mc.timeframeAlignment) || 'N/A',
    rsi: coerceToString(mc.rsi) || 'N/A',
    macd: coerceToString(mc.macd) || 'N/A',
    sentiment: coerceToString(mc.sentiment) || 'N/A',
    prices,
    // Preserved, not defaulted to 'N/A': 'N/A' is a placeholder that reads
    // like a measured value. Absent stays null.
    atr: coerceToString(mc.atr) || null,
    prevDayRange: coerceToString(mc.prevDayRange) || null,
    sessionVwap: coerceToString(mc.sessionVwap) || null,
  };
});

/**
 * Lenient shape coercion for raw AI analysis output. Cross-field business
 * rules (probability↔confidence coupling, family fallback, legacy bridging)
 * are applied afterwards by applySemanticFixups.
 */
export const CoercedTradeAnalysisSchema = z.object({
  coinName: z.any().optional().transform((v) => coerceToString(v ?? 'Unknown Asset') || 'Unknown Asset'),
  direction: CoercedDirectionSchema,
  tradeType: z.any().optional().transform((v) => (v === 'scalp' || v === 'swing' ? v : undefined)),
  tradeTypeManualOverride: z.any().optional().transform((v) => (typeof v === 'boolean' ? v : undefined)),
  confidence: coercedString(),
  probability: z.any().optional(),
  grade: z.any().optional().transform((v) =>
    typeof v === 'string' && ['A', 'B', 'C', 'D', 'F'].includes(v.toUpperCase())
      ? (v.toUpperCase() as 'A' | 'B' | 'C' | 'D' | 'F')
      : undefined
  ),
  strategy: coercedString(),
  // Takes a family name, a known other name ("momentum", "stat-arb") or free text, which is sorted by keywords. If it
  // is missing, applySemanticFixups uses `strategy`.
  strategyFamily: z.any().optional().transform((v) =>
    typeof v === 'string' ? normalizeStrategyFamily(v, classifyStrategyFamily) : undefined
  ),
  activeStrategies: coercedStringArray(),
  entryPoints: z.any().optional().transform((v) => {
    if (Array.isArray(v)) {
      return v.map((ep) => CoercedEntryPointSchema.parse(ep)).filter((ep) => ep.price !== '');
    }
    // A single price or object becomes a list with one entry.
    if (v !== undefined && v !== null && v !== '') {
      return [CoercedEntryPointSchema.parse({ price: v })].filter((ep) => ep.price !== '');
    }
    return [];
  }),
  stopLoss: z.any().optional().transform((v): string => {
    // A price inside an object, such as {level: 94500}.
    if (v && typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      const extracted = obj.level ?? obj.price ?? obj.value ?? obj.text;
      if (typeof extracted === 'number' || typeof extracted === 'string') {
        return cleanPriceField(extracted);
      }
    }
    return cleanPriceField(v);
  }),
  stopLossPercentage: coercedString(),
  originalStopLossPercentage: coercedString(),
  takeProfit: z.any().optional().transform((v) => {
    if (Array.isArray(v)) {
      return v.map((tp) => CoercedTakeProfitSchema.parse(tp)).filter((tp) => tp.price !== '');
    }
    // A single price becomes a list with one target.
    if (v !== undefined && v !== null && v !== '') {
      return [CoercedTakeProfitSchema.parse({ price: v })].filter((tp) => tp.price !== '');
    }
    return [];
  }),
  marketConditions: CoercedMarketConditionsSchema,
  historicalCorrelation: coercedString(),
  createdAt: z.any().optional().transform((v) => (typeof v === 'string' && v ? v : new Date().toISOString())),
  rrRatio: z.any().optional().transform((v): number | undefined => {
    if (typeof v === 'number') return v;
    if (typeof v === 'string') {
      const parsed = parseFloat(v);
      return isNaN(parsed) ? undefined : parsed;
    }
    return undefined;
  }),
  detectedPatternFamily: coercedString(),
  detectedPatterns: z.any().optional().transform((v) =>
    Array.isArray(v) ? v.map((p) => CoercedPatternDetailSchema.parse(p)) : []
  ),
  keyLevels: z.any().optional().transform((v) => {
    if (!v || typeof v !== 'object') return { support: [] as string[], resistance: [] as string[] };
    const kl = v as Record<string, unknown>;
    return {
      support: Array.isArray(kl.support) ? kl.support.map(coerceToString) : [],
      resistance: Array.isArray(kl.resistance) ? kl.resistance.map(coerceToString) : [],
    };
  }),
  isUpdate: z.any().optional().transform((v) => v === true || v === 'true'),
  updateInterval: z.any().optional().transform((v) => (v ? coerceToString(v) || undefined : undefined)),
  validityDurationMinutes: z.any().optional().transform((v): number | undefined => {
    if (v === undefined || v === null) return undefined;
    const n = typeof v === 'number' ? v : parseInt(String(v), 10);
    return !isNaN(n) && n > 0 ? Math.round(n) : undefined;
  }),
  // Complex sub-objects pass through raw; applySemanticFixups validates them.
  devilsAdvocate: z.any().optional(),
  validationWarnings: z.any().optional().transform((v) =>
    Array.isArray(v) ? v.map(coerceToString) : undefined
  ),
  originalConfidence: z.any().optional().transform((v) =>
    typeof v === 'string' ? normalizeConfidence(v) : undefined
  ),
  // An unknown reason is dropped, never turned into another one.
  verdictReview: z.any().optional().transform((v): TradeAnalysis['verdictReview'] => {
    if (!v || typeof v !== 'object') return undefined;
    const rec = v as Record<string, unknown>;
    if (rec.reason !== 'uncited' && rec.reason !== 'ungrounded' && rec.reason !== 'incomplete-plan' && rec.reason !== 'truncated-plan') return undefined;
    return {
      reason: rec.reason,
      from: rec.from === 'Long' || rec.from === 'Short' ? rec.from : undefined,
    };
  }),
  entryTimingScore: z.any().optional(),
  gateResult: z.any().optional(),
  dualScenarioAnalysis: z.any().optional(),
  levelProbabilities: z.any().optional(),
  marketSnapshot: z.any().optional(),
  evidence: z.any().optional(),
  levelCitations: z.any().optional(),
  invalidationCriteria: z.any().optional(),
  analystConsensus: z.any().optional(),
  recommendationContract: z.any().optional(),
  // The app adds these after the first check, and a stored row is checked again later. Without them here, the risk
  // veto, the size and the list of changes would be deleted.
  riskVeto: z.any().optional(),
  positionSize: z.any().optional(),
  sessionGuard: z.any().optional(),
  kellyAdvisory: z.any().optional(),
  fundingRate: z.any().optional(),
  planVersion: z.any().optional(),
  amendsMessageId: z.any().optional(),
  planDiff: z.any().optional(),
  // Must be here as well, or it is dropped before applySemanticFixups sees it.
  levelsCorrected: z.any().optional(),
  levelFixes: z.any().optional(),
});

type CoercedTradeAnalysis = z.infer<typeof CoercedTradeAnalysisSchema>;

/** Safe defaults returned when parsing fails entirely. */
export const createDefaultTradeAnalysis = (): SanitizedTradeAnalysis => ({
  coinName: 'Unknown Asset',
  direction: 'Neutral',
  confidence: 'Medium',
  probability: 65, // Default to Medium/65 to prevent the "always 15%" bug
  probabilitySource: 'inferred', // Our own number, so it must not count for the model's accuracy.
  strategy: 'Analysis unavailable',
  strategyFamily: undefined,
  activeStrategies: [],
  entryPoints: [],
  stopLoss: '',
  takeProfit: [],
  marketConditions: { ...DEFAULT_MARKET_CONDITIONS, prices: { ...DEFAULT_MARKET_CONDITIONS.prices } },
  historicalCorrelation: 'N/A',
  createdAt: new Date().toISOString(),
  detectedPatternFamily: undefined,
  detectedPatterns: [],
  keyLevels: { support: [], resistance: [] },
  isUpdate: false,
  updateInterval: undefined,
});

const DEFAULT_PROBABILITY_REASONING: ProbabilityReasoning = {
  indicatorBasis: '',
  volatilityFactor: '',
  patternMemoryInfluence: '',
  aiAdjustments: '',
};

/**
 * Validate + normalize SL/TP probability estimates, bridging the legacy
 * tp1/tp2/tp3 fields with the tpProbabilities array in both directions.
 * Returns undefined when the input is not a usable object.
 */
const normalizeLevelProbabilities = (lp: unknown): LevelProbabilities | undefined => {
  if (!isRecord(lp)) return undefined;
  const reasoningOf = (v: unknown) => (isRecord(v) ? (v as unknown as ProbabilityReasoning) : undefined); // objects only
  const lr = isRecord(lp.reasoning) ? lp.reasoning : undefined;
  // Always between 0 and 100, whatever the model writes.
  const clampProb = (n: number): number => (Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0);
  const tpProbabilities: LevelProbabilities['tpProbabilities'] = Array.isArray(lp.tpProbabilities)
    ? lp.tpProbabilities.map((item: unknown) => (isRecord(item) ? item : {})).map((p: UnknownRecord) => ({
        level: typeof p.level === 'number' ? p.level : 0,
        probability: clampProb(typeof p.probability === 'number' ? p.probability : 0),
        reasoning: reasoningOf(p.reasoning) || { ...DEFAULT_PROBABILITY_REASONING },
      }))
    : [];
  return {
    slProbability: clampProb(typeof lp.slProbability === 'number' ? lp.slProbability : 0),
    slReasoning: reasoningOf(lp.slReasoning) || reasoningOf(lr?.sl) || { ...DEFAULT_PROBABILITY_REASONING },
    tpProbabilities,
    // Legacy fields for backward compatibility
    tp1Probability: typeof lp.tp1Probability === 'number' ? clampProb(lp.tp1Probability)
      : (typeof tpProbabilities[0]?.probability === 'number' ? tpProbabilities[0].probability : undefined),
    tp2Probability: typeof lp.tp2Probability === 'number' ? clampProb(lp.tp2Probability)
      : (typeof tpProbabilities[1]?.probability === 'number' ? tpProbabilities[1].probability : undefined),
    tp3Probability: typeof lp.tp3Probability === 'number' ? clampProb(lp.tp3Probability)
      : (typeof tpProbabilities[2]?.probability === 'number' ? tpProbabilities[2].probability : undefined),
    reasoning: lr ? {
      sl: reasoningOf(lr.sl) || reasoningOf(lp.slReasoning) || { ...DEFAULT_PROBABILITY_REASONING },
      tp1: reasoningOf(lr.tp1) || tpProbabilities[0]?.reasoning || { ...DEFAULT_PROBABILITY_REASONING },
      tp2: reasoningOf(lr.tp2) || tpProbabilities[1]?.reasoning || undefined,
      tp3: reasoningOf(lr.tp3) || tpProbabilities[2]?.reasoning || undefined,
    } : {
      sl: reasoningOf(lp.slReasoning) || { ...DEFAULT_PROBABILITY_REASONING },
      tp1: tpProbabilities[0]?.reasoning || { ...DEFAULT_PROBABILITY_REASONING },
    },
  };
};

/**
 * Parse on-demand AI probability output: accepts either a wrapped
 * `{ levelProbabilities: ... }` object or a bare probabilities object.
 * Returns null when nothing usable was produced.
 */

/**
 * Reads a price the same way as the rest of the app: "94500 4h" is 94500, and a range is its middle. Null when there is
 * no number.
 */
function parseLevelPrice(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const n = parsePrice(value);
  return Number.isFinite(n) ? n : null;
}

/** Render a repaired level back to the string-price shape the schema uses. */
function formatLevelPrice(value: number): string {
  return String(value);
}

/** The rules between fields, after the shape is fixed. */
export const applySemanticFixups = (raw: CoercedTradeAnalysis): SanitizedTradeAnalysis => {
  const analysis: SanitizedTradeAnalysis = {
    coinName: raw.coinName,
    direction: raw.direction,
    tradeType: raw.tradeType,
    tradeTypeManualOverride: raw.tradeTypeManualOverride,
    confidence: 'Medium',
    probability: 65,
    grade: raw.grade,
    strategy: raw.strategy,
    // Older rows, and models that name no family, get one from the strategy text.
    strategyFamily: raw.strategyFamily ?? classifyStrategyFamily(raw.strategy),
    activeStrategies: raw.activeStrategies,
    entryPoints: raw.entryPoints,
    stopLoss: raw.stopLoss,
    stopLossPercentage: raw.stopLossPercentage || undefined,
    originalStopLossPercentage: raw.originalStopLossPercentage || undefined,
    takeProfit: raw.takeProfit,
    marketConditions: raw.marketConditions,
    historicalCorrelation: raw.historicalCorrelation || 'N/A',
    createdAt: raw.createdAt,
    rrRatio: raw.rrRatio,
    detectedPatternFamily: raw.detectedPatternFamily || undefined,
    detectedPatterns: raw.detectedPatterns,
    keyLevels: raw.keyLevels,
    isUpdate: raw.isUpdate,
    updateInterval: raw.updateInterval,
    validationWarnings: raw.validationWarnings,
    originalConfidence: raw.originalConfidence,
    verdictReview: raw.verdictReview,
    validityDurationMinutes: raw.validityDurationMinutes,
    levelCitations: Array.isArray(raw.levelCitations) ? raw.levelCitations : undefined,
    // Levels that were already moved look fine now, so the earlier note must be kept. A new problem sets it too.
    levelsCorrected: raw.levelsCorrected,
    levelFixes: Array.isArray(raw.levelFixes) ? raw.levelFixes : undefined,
  };

  // ── Probability normalization + confidence derivation (coupled) ──
  let probValue = NaN;
  if (typeof raw.probability === 'number') {
    probValue = raw.probability;
  } else if (typeof raw.probability === 'string') {
    // A range such as "75-80%" becomes its middle.
    const rangeMatch = raw.probability.match(/(\d+(?:\.\d+)?)\s*[-–—~]\s*(\d+(?:\.\d+)?)/);
    if (rangeMatch) {
      probValue = (parseFloat(rangeMatch[1]) + parseFloat(rangeMatch[2])) / 2;
    } else {
      const cleanProb = raw.probability.replace(/[^0-9.]/g, '');
      if (cleanProb.length > 0) probValue = parseFloat(cleanProb);
    }
  }

  // Treat 0 or negative as missing/invalid to avoid the "always 15%" bug.
  if (!isNaN(probValue) && probValue > 0) {
    // 0.85 means 85. A plain 1 means 1%, not 100%.
    if (probValue < 1) probValue = probValue * 100;
    if (probValue > 100) probValue = 100;
    analysis.probability = Math.round(probValue);
    analysis.probabilitySource = 'stated';

    // Only an answer that says 'Avoid' is an Avoid. A low number alone is a real, weak opinion.
    if (normalizeConfidence(raw.confidence) === 'Avoid') {
      analysis.confidence = 'Avoid';
    } else if (analysis.probability >= CONFIDENCE_LADDER.high) analysis.confidence = 'High';
    else if (analysis.probability >= CONFIDENCE_LADDER.medium) analysis.confidence = 'Medium';
    else analysis.confidence = 'Low'; // genuine 1–54 % → Low, not Avoid (CONFIDENCE_LADDER)
  } else {
    // No number: use the confidence word.
    const conf = normalizeConfidence(raw.confidence) ?? 'Medium';
    analysis.confidence = conf;
    analysis.probability = conf === 'High' ? 85 : conf === 'Low' ? 45 : conf === 'Avoid' ? 15 : 65;
    // Made up from a word, so it is marked.
    analysis.probabilitySource = 'inferred';
  }

  // Avoid is a no-trade grade, never a Long/Short ticket.
  if (analysis.confidence === 'Avoid') {
    analysis.direction = 'Neutral';
  }

  // The stop or a target is on the wrong side of the entry, for example a long with its stop above it. Without this
  // check, such a plan would later count as an instant win. It is mirrored and sorted, and marked as corrected.
  const orderEntry = parseLevelPrice(analysis.entryPoints[0]?.price);
  if (analysis.direction !== 'Neutral' && orderEntry !== null && orderEntry > 0) {
    const order = sanitizeLevelOrdering(
      analysis.direction,
      orderEntry,
      parseLevelPrice(analysis.stopLoss),
      analysis.takeProfit.map((tp) => parseLevelPrice(tp.price)),
    );
    if (!order.ok) {
      analysis.levelsCorrected = true;
      analysis.levelFixes = order.fixes;
      if (order.correctedStopLoss !== null && parseLevelPrice(analysis.stopLoss) !== order.correctedStopLoss) {
        analysis.stopLoss = formatLevelPrice(order.correctedStopLoss);
      }
      // A new list: the input must not be changed.
      analysis.takeProfit = analysis.takeProfit.map((tp, i) => {
        const corrected = order.correctedTakeProfits[i];
        return corrected !== null && parseLevelPrice(tp.price) !== corrected
          ? { ...tp, price: formatLevelPrice(corrected) }
          : tp;
      });
    }
  }

  // ── Pattern family fallback mined from marketConditions.pattern ──
  if (!analysis.detectedPatternFamily && analysis.marketConditions?.pattern) {
    const pat = analysis.marketConditions.pattern.toUpperCase();
    if (pat.includes('FAMILY A')) analysis.detectedPatternFamily = 'Family A';
    else if (pat.includes('FAMILY B')) analysis.detectedPatternFamily = 'Family B';
    else if (pat.includes('FAMILY C')) analysis.detectedPatternFamily = 'Family C';
    else if (pat.includes('OMEGA')) analysis.detectedPatternFamily = 'Family Omega';
  }

  // ── Gate result: sanitize string arrays, pass the rest through ──
  if (raw.gateResult && typeof raw.gateResult === 'object') {
    const gr = raw.gateResult as Record<string, unknown>;
    analysis.gateResult = {
      ...(gr as TradeAnalysis['gateResult']),
      warnings: Array.isArray(gr.warnings) ? gr.warnings.map(coerceToString) : [],
      insights: Array.isArray(gr.insights) ? gr.insights.map(coerceToString) : [],
    } as TradeAnalysis['gateResult'];
  }

  // ── Level probabilities: validate + legacy tp1/2/3 ↔ tpProbabilities bridge ──
  const normalizedProbs = normalizeLevelProbabilities(raw.levelProbabilities);
  if (normalizedProbs) {
    analysis.levelProbabilities = normalizedProbs;
  }

  // Two scenarios
  if (isRecord(raw.dualScenarioAnalysis)) {
    const dsa = raw.dualScenarioAnalysis;
    const cleanScenario = (s: unknown) => (!isRecord(s) ? undefined : {
      trigger: coerceToString(s.trigger),
      confirmation: coerceToString(s.confirmation),
      target: coerceToString(s.target),
      invalidation: coerceToString(s.invalidation),
    });
    const bullish = cleanScenario(dsa.bullish);
    const bearish = cleanScenario(dsa.bearish);
    if (bullish && bearish) {
      analysis.dualScenarioAnalysis = {
        bullish,
        bearish,
        // Anything unclear becomes 'neutral', never a direction.
        selectedScenario: oneOf(['bullish', 'bearish', 'neutral'] as const, dsa.selectedScenario) ?? 'neutral',
        selectionReasoning: coerceToString(dsa.selectionReasoning),
        confidenceInSelection: typeof dsa.confidenceInSelection === 'number'
          ? Math.max(0, Math.min(100, dsa.confidenceInSelection))
          : 50,
      };
    }
  }

  // ── Evidence-bound claims: caps + state coercion ──
  if (Array.isArray(raw.evidence)) {
    const VALID_STATES = ['observed', 'partial', 'unobserved'] as const;
    const claims: NonNullable<TradeAnalysis['evidence']> = [];
    for (const item of (raw.evidence as unknown[]).slice(0, 8)) {
      if (!isRecord(item) || typeof item.claim !== 'string') continue;
      const claim = sanitizeJSONString(item.claim).slice(0, 300);
      if (!claim) continue;
      const sources = Array.isArray(item.sources)
        ? item.sources.filter((s: unknown) => typeof s === 'string').map((s: string) => sanitizeJSONString(s).slice(0, 120)).slice(0, 6)
        : [];
      const state = oneOf(VALID_STATES, item.state) ?? (sources.length > 0 ? 'partial' : 'unobserved');
      const note = typeof item.note === 'string' ? sanitizeJSONString(item.note).slice(0, 200) : undefined;
      claims.push({ claim, sources, state, ...(note ? { note } : {}) });
    }
    if (claims.length > 0) analysis.evidence = claims;
  }

  // ── Invalidation contract: caps + category coercion ──
  if (Array.isArray(raw.invalidationCriteria)) {
    const VALID_CATEGORIES = ['price', 'time', 'structure', 'signal'] as const;
    const criteria: NonNullable<TradeAnalysis['invalidationCriteria']> = [];
    for (const item of (raw.invalidationCriteria as unknown[]).slice(0, 5)) {
      if (!isRecord(item)) continue;
      const level = typeof item.level === 'string' ? sanitizeJSONString(item.level).slice(0, 60)
        : (typeof item.level === 'number' ? String(item.level) : '');
      const condition = typeof item.condition === 'string' ? sanitizeJSONString(item.condition).slice(0, 200) : '';
      if (!level || !condition) continue;
      const category = oneOf(VALID_CATEGORIES, item.category);
      const note = typeof item.note === 'string' ? sanitizeJSONString(item.note).slice(0, 200) : undefined;
      criteria.push({ level, condition, ...(category ? { category } : {}), ...(note ? { note } : {}) });
    }
    if (criteria.length > 0) analysis.invalidationCriteria = criteria;
  }

  // ── Pass-through fields (app-computed or free-form) ──
  if (raw.devilsAdvocate && typeof raw.devilsAdvocate === 'object') {
    analysis.devilsAdvocate = raw.devilsAdvocate as TradeAnalysis['devilsAdvocate'];
  }
  if (raw.entryTimingScore && typeof raw.entryTimingScore === 'object') {
    analysis.entryTimingScore = raw.entryTimingScore as TradeAnalysis['entryTimingScore'];
  }
  if (raw.marketSnapshot !== undefined) {
    analysis.marketSnapshot = raw.marketSnapshot;
  }
  if (raw.analystConsensus && typeof raw.analystConsensus === 'object') {
    analysis.analystConsensus = raw.analystConsensus as TradeAnalysis['analystConsensus'];
  }
  if (raw.recommendationContract && typeof raw.recommendationContract === 'object') {
    analysis.recommendationContract = raw.recommendationContract as TradeAnalysis['recommendationContract'];
  }
  if (typeof raw.riskVeto === 'string') analysis.riskVeto = raw.riskVeto;
  if (raw.positionSize && typeof raw.positionSize === 'object') {
    analysis.positionSize = raw.positionSize as TradeAnalysis['positionSize'];
  }
  if (raw.sessionGuard && typeof raw.sessionGuard === 'object') {
    analysis.sessionGuard = raw.sessionGuard as TradeAnalysis['sessionGuard'];
  }
  if (typeof raw.kellyAdvisory === 'string') analysis.kellyAdvisory = raw.kellyAdvisory;
  // null means it couldn't be fetched, which is not 0%.
  if (typeof raw.fundingRate === 'number' || raw.fundingRate === null) {
    analysis.fundingRate = raw.fundingRate;
  }
  if (typeof raw.planVersion === 'number') analysis.planVersion = raw.planVersion;
  if (typeof raw.amendsMessageId === 'string') analysis.amendsMessageId = raw.amendsMessageId;
  if (typeof raw.planDiff === 'string') analysis.planDiff = raw.planDiff;

  return analysis;
};

/**
 * The live AI-boundary parser: lenient coercion + semantic fixups.
 * Total parse failure yields safe defaults instead of throwing.
 */
const SanitizedTradeAnalysisSchema = CoercedTradeAnalysisSchema.transform(applySemanticFixups);

export const parseTradeAnalysis = (raw: unknown): SanitizedTradeAnalysis => {
  if (!raw || typeof raw !== 'object') return createDefaultTradeAnalysis();
  // Some providers name the asset "symbol" or "asset" instead of "coinName".
  const obj = raw as Record<string, unknown>;
  const withCoin = obj.coinName ? obj : { ...obj, coinName: obj.symbol ?? obj.asset ?? 'Unknown Asset' };
  const result = SanitizedTradeAnalysisSchema.safeParse(withCoin);
  if (!result.success) return createDefaultTradeAnalysis();
  const data = result.data;
  // An answer without any content would pass with defaults and look like a real "Medium 65%" trade, so it is marked. A
  // real "Avoid" has content and stays.
  const hasSubstance =
    data.entryPoints.length > 0 || data.stopLoss !== '' || data.takeProfit.length > 0 ||
    data.strategy !== '' || data.direction !== 'Neutral' || data.confidence !== 'Medium';
  if (!hasSubstance) {
    return { ...createDefaultTradeAnalysis(), validationWarnings: ['No trade plan extracted from the AI response.'] };
  }
  return data;
};
