/** One closed trade: the confidence the model gave, and how it ended. */
export interface CalibrationEntry {
  timestamp: string;
  confidence: 'High' | 'Medium' | 'Low' | 'Avoid';
  outcome: 'WIN' | 'LOSS';
}

/** `detectTradingSession` has the hours. `overlap` is when both London and New York are open. */
export type TradingSession = 'asian' | 'london' | 'new_york' | 'overlap';

export interface GranularCalibrationEntry extends CalibrationEntry {
  coin?: string;
  pattern?: string;
  timeframe?: string;
  regime?: 'trending' | 'ranging' | 'volatile' | 'compression';
  /** The provider's id. */
  provider?: string;
  session?: TradingSession;
}

export interface ConfidenceCalibrationStats {
  wins: number;
  losses: number;
  total: number;
}

export interface GranularCalibration {
  byCoin: { [coin: string]: ConfidenceCalibrationStats };
  byPattern: { [pattern: string]: ConfidenceCalibrationStats };
  byTimeframe: { [tf: string]: ConfidenceCalibrationStats };
  byRegime: { [regime: string]: ConfidenceCalibrationStats };
  byProvider: { [providerId: string]: ConfidenceCalibrationStats };
  bySession: { [session: string]: ConfidenceCalibrationStats };
  byDayOfWeek: { [day: string]: ConfidenceCalibrationStats };
}

/**
 * Correlation risk assessment result
 */
export interface CorrelationRiskResult {
  btcDominance: number | null;      // null = CoinGecko unavailable, NOT 50%
  btcDominanceTrend: 'rising' | 'falling' | 'stable' | 'unavailable';
  btcAtMajorLevel: boolean;
  btcLevelType: 'support' | 'resistance' | 'none';
  btcLevelPrice: number | null;
  correlationRiskScore: number;     // 0-100, higher = more risk
  warnings: string[];
}

/**
 * Backtest simulation result for a trade signal
 */
export interface BacktestResult {
  wouldHaveTriggered: boolean;      // Did price reach entry?
  /** WIN/LOSS are settled. NOT_TRIGGERED means the ENTRY NEVER FILLED.
   *  ENTERED_OPEN means the entry filled but neither SL nor TP was hit
   *  inside the lookback — a live position, not a missed signal. Older
   *  persisted rows used NOT_TRIGGERED for both; readers must treat a
   *  NOT_TRIGGERED row whose wouldHaveTriggered is true as ENTERED_OPEN. */
  outcome: 'WIN' | 'LOSS' | 'NOT_TRIGGERED' | 'ENTERED_OPEN';
  hitTarget: 'TP1' | 'TP2' | 'TP3' | 'SL' | 'NONE';
  maxDrawdown: number;              // % drawdown during trade
  /**
   * MAE over the LIVE position window (entry→exit candle), raw price percent.
   * Present only for resolved outcomes — the scan's `maxDrawdown` keeps
   * accruing past the exit, so displays and gate decisions prefer this when
   * a position actually closed.
   */
  maePercent?: number;
  timeToOutcome: number;            // Candles until outcome
  priceAtExit: number;
  simulationDetails: string;
}

export interface ConfidenceCalibration {
  high: ConfidenceCalibrationStats;
  medium: ConfidenceCalibrationStats;
  low: ConfidenceCalibrationStats;
  avoid: ConfidenceCalibrationStats;
  lastUpdated?: string;
  /** The trades behind the counts above, from the last 90 days. */
  entries?: CalibrationEntry[];
  granular?: GranularCalibration;
  granularEntries?: GranularCalibrationEntry[];
}
