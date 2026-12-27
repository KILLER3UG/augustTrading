/**
 * Deterministic technical, volume/orderflow, structure, and derivatives
 * indicator snapshot captured at a single point in time (either at entry/fill
 * for model inputs X, or at exit/settlement for post-entry outcome analysis y).
 *
 * Every absent measurement stays omitted (`undefined`), never zero-filled.
 */
export interface TradeIndicatorSnapshot {
  interval: '15m' | '1h' | '4h';
  capturedAt: number;
  source: 'live_candles' | 'backfill_candles';
  // Momentum & Oscillators
  rsi6?: number;
  rsi14?: number;
  rsiTrend?: 'overbought' | 'oversold' | 'neutral';
  macdDif?: number;
  macdDea?: number;
  macdHist?: number;
  macdTrend?: 'bullish' | 'bearish' | 'neutral';
  stochK?: number;
  stochD?: number;
  roc5?: number;
  roc20?: number;
  momentumState?: 'accelerating_up' | 'decelerating_up' | 'accelerating_down' | 'decelerating_down' | 'neutral';
  rsiDivergence?: 'bullish' | 'bearish' | 'none';
  macdDivergence?: 'bullish' | 'bearish' | 'none';
  // Trend & Structure
  ema20?: number;
  ema50?: number;
  ema200?: number;
  priceVsEma20Pct?: number;
  priceVsEma50Pct?: number;
  priceVsEma200Pct?: number;
  emaStack?: 'bullish' | 'bearish' | 'mixed';
  adx?: number;
  plusDi?: number;
  minusDi?: number;
  adxRegime?: 'strong_trend_up' | 'strong_trend_down' | 'weak_trend_up' | 'weak_trend_down' | 'ranging' | 'volatile_chop' | 'compression' | 'unavailable';
  trendStrength?: 'strong_bullish' | 'bullish' | 'neutral' | 'bearish' | 'strong_bearish';
  ichimokuVsCloud?: 'above' | 'inside' | 'below';
  // Volatility & Stop Calibration
  atr?: number;
  atrPct?: number;
  stopInAtr?: number;
  bbPercentB?: number;
  bbBandwidth?: number;
  // Volume, Order Flow & Profile
  rvol?: number;
  volumeTrend?: 'high' | 'low' | 'normal';
  obvTrend?: 'rising' | 'falling' | 'flat';
  obvDivergence?: 'bullish' | 'bearish' | 'none';
  cvdTrend?: 'buyers_control' | 'sellers_control' | 'balanced';
  priceVsPoc?: 'above' | 'at' | 'below';
  valueAreaPos?: 'above' | 'inside' | 'below';
  vwapDistPct?: number;
  vwapBias?: 'bullish' | 'bearish' | 'neutral';
  bookImbalancePct?: number;
  // Multi-Timeframe Alignment
  tfTrends?: Partial<Record<'15m' | '1h' | '4h', 'bullish' | 'bearish' | 'neutral'>>;
  htfAlignedWithSide?: boolean;
  // Derivatives Positioning & Crowding
  fundingRate?: number;
  minutesToNextFunding?: number;
  oiUsd?: number;
  oiChange24hPct?: number;
  oiPriceQuadrant?: 'new_longs' | 'new_shorts' | 'short_covering' | 'long_liquidation' | 'flat';
  longShortRatio?: number;
  topTraderRatio?: number;
  takerBuySellRatio?: number;
  // BTC Market-Tide Context (altcoin entries only; omitted on BTCUSDT)
  btcTrend1h?: 'bullish' | 'bearish' | 'neutral';
  btcTrend4h?: 'bullish' | 'bearish' | 'neutral';
  btcRsi14?: number;
  btcChange1hPct?: number;
  btcFundingRate?: number;
  symbolBetaToBtc?: number;
}

/** Post-entry indicator shifts from entry to exit (strictly outcome-side, never input X). */
export interface TradeIndicatorDeltas {
  rsi14Delta?: number;
  adxDelta?: number;
  atrPctDelta?: number;
  bbPercentBDelta?: number;
  rvolDelta?: number;
  vwapDistPctDelta?: number;
  ema20Crossed?: boolean;
  macdFlipped?: boolean;
  cvdFlipped?: boolean;
  htfAlignmentFlipped?: boolean;
  fundingDelta?: number;
  oiChangePct?: number;
}

/** Deterministic, evidence-backed attribution explaining how a trade won or lost. */
export interface TradeOutcomeAttribution {
  patternTags: string[];
  deltas?: TradeIndicatorDeltas;
  summary: string;
}

/**
 * Entry-time market, sizing, and microstructure snapshot for a paper trade.
 * Strictly knowable AT DECISION / FILL TIME — zero post-entry or outcome fields
 * belong here so ML/fine-tuning pipelines never suffer label leakage.
 */
export interface PaperEntryContext {
  orderType: 'market' | 'limit';
  entryFillSource?: 'order_book' | 'spread_fallback' | 'price_fallback' | 'limit_maker';
  bestBid?: number;
  bestAsk?: number;
  spreadBps?: number;
  markPriceAtEntry?: number;
  basisBps?: number;
  fundingRateAtEntry?: number;
  entrySlippageBps?: number;
  notionalUsd?: number;
  initialQty?: number;
  marginUsd?: number;
  riskUsd?: number;
  accountEquityAtEntryUsd?: number;
  riskPctOfEquity?: number;
  openPositionsAtEntry?: number;
  correlatedBetaHeatPct?: number;
  initialStopLoss?: number;
  initialTakeProfits?: number[];
  initialPlannedRr?: number;
  stopDistancePct?: number;
  regime?: string;
  regimesByTf?: Partial<Record<'15m' | '1h' | '4h', string>>;
  spotVsPerp?: string;
  replayBaseRate?: { sampleCount: number; winRate: number; expectancyR: number };
  orderCreatedAt?: number;
  indicatorsAtEntry?: TradeIndicatorSnapshot;
  sessionUtc: 'asia' | 'london' | 'ny' | 'overlap';
  entryHourUtc: number;
  entryDayOfWeekUtc: number;
}
