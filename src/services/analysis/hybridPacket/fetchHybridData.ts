/** Fetches the market data of one coin and calculates the packet from it. */
import { HARNESS_TIMEFRAMES, type HarnessTimeframe } from '../../../constants/harnessDataContract';
import { devLog } from '../../../utils/devLog';
import { htfPhaseAgreement } from '../../../utils/htfPhase';
import { detectChartPatterns } from '../../../utils/patternDetection';
import { premiumDiscountAcross } from '../../market/structure/rangePosition';
import { buildSmcStructureRead } from '../../market/structure/structureRead';
import { getSessionContext } from '../../infrastructure/SessionService';
import { scanCandlePatterns } from '../candlePatterns/scanCandlePatterns';
import {
    fetchCompleteMarketSnapshot, fetchDerivativesData, fetchOrderBookDepth, fetchRecentLiquidations,
    type DerivativesData, type Kline, type LiquidationData, type OrderBookData,
} from '../MarketDataService';
import { generateNumericChartData } from '../NumericChartService';
import { classifyPattern } from '../PatternClassificationService';
import {
    calculateAdvancedVolume, calculateConfluenceScore, calculateEnhancedKeyLevels, calculateIchimoku, calculateIndicators,
    calculateMomentum, calculateRegime, calculateVWAP,
} from '../TechnicalAnalysisService';
import { analyzeCandleHistory } from './candleHistory';
import { detectLiquiditySweeps } from './liquiditySweeps';
import { buildMarketContext, readLive1h, type MarketContext } from './marketContext';
import type { HybridDataPacket } from './types';

type Snapshot = Awaited<ReturnType<typeof fetchCompleteMarketSnapshot>>;

/** Funding above 0.05% reads as bullish, below -0.05% as bearish. */
const FUNDING_LEAN = 0.0005;

const perTimeframe = <T>(read: (timeframe: HarnessTimeframe) => T): Record<HarnessTimeframe, T> => ({
    '15m': read('15m'),
    '1h': read('1h'),
    '4h': read('4h'),
    '1d': read('1d'),
});

const findUnavailable = (
    { availability }: Snapshot, derivatives: DerivativesData, orderBook: OrderBookData, liquidations: LiquidationData,
): string[] => [
    ...(availability.marketData ? [] : ['current market ticker']),
    ...HARNESS_TIMEFRAMES.filter(tf => !availability.klines[tf]).map(tf => `${tf} candles`),
    ...(availability.fundingRate ? [] : ['funding rate']),
    ...(derivatives.available === false ? ['derivatives'] : []),
    ...(orderBook.available === false ? ['order book'] : []),
    ...(liquidations.available === false ? ['liquidations'] : []),
];

const readFundingSentiment = (rate: number | null): HybridDataPacket['fundingRateSentiment'] => {
    if (rate === null) return 'neutral';
    return rate > FUNDING_LEAN ? 'bullish' : rate < -FUNDING_LEAN ? 'bearish' : 'neutral';
};

/** Levels the price may be drawn to. `tested` means it is already at or past the level. */
const drawLevels = (
    { week, prevWeek, prevMonth }: MarketContext, price: number,
): { label: string; price: number; tested: boolean }[] => {
    const above = (label: string, level: number) => ({ label, price: level, tested: price >= level });
    const below = (label: string, level: number) => ({ label, price: level, tested: price <= level });
    return [
        ...(prevWeek ? [above('PWH', prevWeek.high), below('PWL', prevWeek.low)] : []),
        ...(prevMonth ? [above('PMH', prevMonth.high), below('PML', prevMonth.low)] : []),
        ...(week ? [{ label: 'weekly open', price: week.open, tested: false }] : []),
    ];
};

const calculatePacket = (
    snapshot: Snapshot, derivatives: DerivativesData, orderBook: OrderBookData, liquidations: LiquidationData,
): HybridDataPacket => {
    const { klines, marketData, fundingRate } = snapshot;
    const price = marketData.currentPrice;
    const unavailableSources = findUnavailable(snapshot, derivatives, orderBook, liquidations);

    const indicators = perTimeframe(tf => calculateIndicators(klines[tf]));
    const regime = calculateRegime(klines['1h']);
    const advancedVolume = calculateAdvancedVolume(klines['1h']);
    const momentum = { '1h': calculateMomentum(klines['1h']), '4h': calculateMomentum(klines['4h']) };
    const detectedPatterns = perTimeframe(tf => scanCandlePatterns(klines[tf], 30));
    const marketContext = buildMarketContext(klines['4h'], klines['1d']);

    const sweepLevels = (tf: HarnessTimeframe) => {
        const { recentSwingHigh, recentSwingLow } = detectedPatterns[tf];
        return [
            { price: marketData.price24hHigh, label: '24h high' },
            { price: marketData.price24hLow, label: '24h low' },
            ...(recentSwingHigh !== undefined ? [{ price: recentSwingHigh, label: 'swing high' }] : []),
            ...(recentSwingLow !== undefined ? [{ price: recentSwingLow, label: 'swing low' }] : []),
        ];
    };
    // Fastest timeframe first: the slowest one weighs the most in the reads below.
    const eachTimeframe = <T>(build: (timeframe: HarnessTimeframe, candles: Kline[]) => T): T[] =>
        HARNESS_TIMEFRAMES.map(tf => build(tf, klines[tf]));

    return {
        symbol: marketData.symbol,
        marketData,
        dataTimestamp: new Date().toISOString(),
        dataQuality: {
            status: unavailableSources.length > 0 ? 'degraded' : 'complete',
            unavailableSources,
            checkedAt: new Date().toISOString(),
        },

        indicators,
        confluence: calculateConfluenceScore(indicators),
        regime,
        advancedVolume,
        enhancedKeyLevels: calculateEnhancedKeyLevels(klines['4h'], '4h'),
        vwap: { '1h': calculateVWAP(klines['1h']) },
        ichimoku: { '1h': calculateIchimoku(klines['1h']), '4h': calculateIchimoku(klines['4h']) },
        momentum,

        fundingRate,
        fundingRateSentiment: readFundingSentiment(fundingRate),
        derivatives,
        orderBook,
        liquidations,
        session: getSessionContext(),

        patternClassification: classifyPattern({ indicators, regime, advancedVolume, momentum }),
        candleHistory: perTimeframe(tf => analyzeCandleHistory(klines[tf])),
        detectedPatterns,
        chartPatterns: perTimeframe(tf => detectChartPatterns(klines[tf])),
        chartRepresentation: perTimeframe(tf => generateNumericChartData(klines[tf], tf)),
        liquiditySweeps: detectLiquiditySweeps(
            eachTimeframe((timeframe, candles) => ({ timeframe, klines: candles, levels: sweepLevels(timeframe) }))),
        smcStructure: buildSmcStructureRead({
            klines1h: klines['1h'],
            klines4h: klines['4h'],
            currentPrice: price,
            dolLevels: drawLevels(marketContext, price),
        }),
        htfBarState: htfPhaseAgreement(eachTimeframe((timeframe, bars) => ({ timeframe, bars })), { price }),
        mtfPremiumDiscount: premiumDiscountAcross(
            eachTimeframe((timeframe, candles) => ({ timeframe, klines: candles })), { currentPrice: price }),
        marketContext,
        live1h: readLive1h(klines['1h'], price),
    };
};

export const fetchHybridData = async (symbol: string): Promise<HybridDataPacket> => {
    devLog(`[HybridPacket] Fetching ${symbol}...`);
    const [snapshot, derivatives, orderBook, liquidations] = await Promise.all([
        fetchCompleteMarketSnapshot(symbol),
        fetchDerivativesData(symbol),
        fetchOrderBookDepth(symbol),
        fetchRecentLiquidations(symbol),
    ]);
    const packet = calculatePacket(snapshot, derivatives, orderBook, liquidations);
    devLog(`[HybridPacket] ${symbol} ready: ${packet.regime.regime}, confluence ${packet.confluence.score}/100`,
        { missing: packet.dataQuality.unavailableSources });
    return packet;
};
