import type { AIProvider } from '../../../types';

export type FamilyKey = 'familyA' | 'familyB' | 'familyC' | 'familyOmega';
export type RegimeKey = 'trending' | 'ranging' | 'volatile' | 'compression';
export type ConfidenceKey = 'high' | 'medium' | 'low';
export type RecentTrend = 'improving' | 'stable' | 'declining';
export type TradeType = 'reversal' | 'continuation' | 'breakout' | 'range' | 'unknown';

/** `winRate` is in percent. */
export interface PerformanceStats {
    wins: number;
    losses: number;
    total: number;
    winRate: number;
}

export interface ModelPerformance {
    provider: AIProvider;
    overallStats: PerformanceStats;
    byFamily: Record<FamilyKey, PerformanceStats>;
    byRegime: Record<RegimeKey, PerformanceStats>;
    byConfidence: Record<ConfidenceKey, PerformanceStats>;
    recentTrend: RecentTrend;
    lastUpdated: string;
}

/** By provider id. */
export type AllModelPerformances = Record<string, ModelPerformance>;

export interface RecentTradeEntry {
    timestamp: string;
    provider: AIProvider;
    isWin: boolean;
    tradeType: TradeType;
    family?: string;
}

/** The last trades of every provider, in the order they were added. */
export interface RollingWindowData {
    entries: RecentTradeEntry[];
    lastUpdated: string;
}

/** The results behind each confidence word of one provider. */
export type ConfidenceBuckets = Record<ConfidenceKey, { wins: number; total: number }>;

export interface ConfidenceCalibrationData {
    providers: Record<string, ConfidenceBuckets>;
    lastUpdated: string;
}
