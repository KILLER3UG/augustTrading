/** The hybrid packet: everything August calculates about one coin before an AI model reads it. */
import type { HarnessTimeframe } from '../../../constants/harnessDataContract';
import type { HtfPhaseRead } from '../../../utils/htfPhase';
import type { DetectedPattern } from '../../../utils/patternDetection';
import type { MtfPremiumDiscount } from '../../market/structure/rangePosition';
import type { SmcStructureRead } from '../../market/structure/structureRead';
import type { SessionContext } from '../../infrastructure/SessionService';
import type { CandlePatternScan } from '../candlePatterns/scanCandlePatterns';
import type { DerivativesData, LiquidationData, MarketData, OrderBookData } from '../MarketDataService';
import type { NumericChartData } from '../NumericChartService';
import type { ClassificationResult } from '../PatternClassificationService';
import type {
    AdvancedVolumeAnalysis, ConfluenceResult, IchimokuData, KeyLevelsEnhanced, MomentumIndicators, RegimeAnalysis,
    TechnicalIndicators, VWAPData,
} from '../TechnicalAnalysisService';
import type { CandleHistory } from './candleHistory';
import type { LiquiditySweep } from './liquiditySweeps';
import type { LiveCandle, MarketContext } from './marketContext';

type PerTimeframe<T> = Record<HarnessTimeframe, T>;

export interface HybridDataPacket {
    symbol: string;
    marketData: MarketData;
    dataTimestamp: string;
    dataQuality: {
        status: 'complete' | 'degraded';
        unavailableSources: string[];
        checkedAt: string;
    };

    indicators: PerTimeframe<TechnicalIndicators>;
    confluence: ConfluenceResult;
    /** From 1h candles. */
    regime: RegimeAnalysis;
    /** From 1h candles. */
    advancedVolume: AdvancedVolumeAnalysis;
    /** From 4h candles. */
    enhancedKeyLevels: KeyLevelsEnhanced;
    vwap: { '1h': VWAPData };
    ichimoku: { '1h': IchimokuData; '4h': IchimokuData };
    momentum: { '1h': MomentumIndicators; '4h': MomentumIndicators };

    /** Null when it could not be read, so the text can say so instead of showing 0%. */
    fundingRate: number | null;
    fundingRateSentiment: 'bullish' | 'bearish' | 'neutral';
    derivatives: DerivativesData;
    orderBook: OrderBookData;
    liquidations: LiquidationData;
    session: SessionContext;

    patternClassification: ClassificationResult;
    candleHistory: PerTimeframe<CandleHistory>;
    /** Candle patterns such as a pin bar, in the last 30 closed candles. */
    detectedPatterns: PerTimeframe<CandlePatternScan>;
    /** Larger shapes such as a triangle, in all 300 candles. They take dozens of candles to form. */
    chartPatterns: PerTimeframe<DetectedPattern[]>;
    chartRepresentation: PerTimeframe<NumericChartData>;
    liquiditySweeps: LiquiditySweep[];
    smcStructure: SmcStructureRead;
    /** What each timeframe's candle is doing now, against its last closed one. */
    htfBarState: HtfPhaseRead;
    /** A low price on 15m can still be a high price on 1d, so every timeframe has its own read. */
    mtfPremiumDiscount: MtfPremiumDiscount;
    marketContext: MarketContext;
    /** Missing when there are no 1h candles. */
    live1h?: LiveCandle;
}
