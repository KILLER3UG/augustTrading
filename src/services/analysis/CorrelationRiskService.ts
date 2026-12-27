import type { CorrelationRiskResult } from '../../types';
import { COINGECKO_API_BASE } from '../../config/exchangeEndpoints';
import { fetchMarketData, fetchOHLCV } from './MarketDataService';
import { calculateKeyLevels } from './TechnicalAnalysisService';

/**
 * How much Bitcoin can move an altcoin trade: its share of the market (dominance) and whether it is at a key level.
 */

const DOMINANCE_CACHE_MS = 5 * 60_000;
const LEVELS_CACHE_MS = 60_000;
/** The analysis waits for CoinGecko, so a slow answer is dropped. */
const COINGECKO_TIMEOUT_MS = 8000;
/** 1% of the price counts as being at a level. */
const LEVEL_DISTANCE = 0.01;

let dominanceCache: { value: number; timestamp: number } | null = null;
let levelsCache: { support: number[]; resistance: number[]; timestamp: number } | null = null;

export const __resetBtcDominanceCacheForTests = (): void => { dominanceCache = null; };

/** Bitcoin's share of the whole market, in percent. The last known value when CoinGecko fails, or null. */
export const fetchBTCDominance = async (): Promise<number | null> => {
    if (dominanceCache && Date.now() - dominanceCache.timestamp < DOMINANCE_CACHE_MS) return dominanceCache.value;

    try {
        const response = await fetch(`${COINGECKO_API_BASE}/global`, {
            method: 'GET',
            headers: { 'Accept': 'application/json' },
            signal: AbortSignal.timeout(COINGECKO_TIMEOUT_MS),
        });
        if (!response.ok) {
            console.warn('[CorrelationRiskService] CoinGecko API failed, using fallback');
            return dominanceCache?.value ?? null;
        }
        const data = await response.json();
        const dominance = data.data?.market_cap_percentage?.btc ?? null;
        // An answer without the number is not kept, or it would hide the next good one for five minutes.
        if (typeof dominance === 'number' && Number.isFinite(dominance)) {
            dominanceCache = { value: dominance, timestamp: Date.now() };
        }
        return dominance;
    } catch (error) {
        console.error('[CorrelationRiskService] Failed to fetch BTC dominance:', error);
        return dominanceCache?.value ?? null;
    }
};

/**
 * Reads only CoinGecko's own dominance change. The change of the whole market is no substitute: when altcoins rise and
 * Bitcoin stands still, the market grows while dominance falls.
 */
export const getBTCDominanceTrend = async (): Promise<'rising' | 'falling' | 'stable' | 'unavailable'> => {
    try {
        const response = await fetch(`${COINGECKO_API_BASE}/global`, {
            signal: AbortSignal.timeout(COINGECKO_TIMEOUT_MS),
        });
        if (!response.ok) return 'unavailable';
        const data = await response.json();
        const change = data?.data?.btc_dominance_change_percentage_24h;
        if (typeof change !== 'number' || !Number.isFinite(change)) return 'unavailable';
        if (change > 0.5) return 'rising';
        if (change < -0.5) return 'falling';
        return 'stable';
    } catch {
        return 'unavailable';
    }
};

type BtcLevel = { type: 'support' | 'resistance' | 'none'; price: number | null; atResistance: boolean };

const NO_LEVEL: BtcLevel = { type: 'none', price: null, atResistance: false };

/** The 4h level that Bitcoin is at. Support is named first when it is at both. */
const findBtcLevel = async (): Promise<BtcLevel> => {
    try {
        const [marketData, candles] = await Promise.all([
            fetchMarketData('BTCUSDT'),
            fetchOHLCV('BTCUSDT', '4h', 100),
        ]);
        if (!levelsCache || Date.now() - levelsCache.timestamp >= LEVELS_CACHE_MS) {
            const { support, resistance } = calculateKeyLevels(candles);
            levelsCache = { support, resistance, timestamp: Date.now() };
        }
        const price = marketData.currentPrice;
        const isNear = (level: number): boolean => Math.abs(price - level) <= price * LEVEL_DISTANCE;
        const support = levelsCache.support.find(isNear);
        const resistance = levelsCache.resistance.find(isNear);
        const atResistance = resistance !== undefined;
        if (support !== undefined) return { type: 'support', price: support, atResistance };
        if (atResistance) return { type: 'resistance', price: resistance, atResistance };
        return NO_LEVEL;
    } catch (error) {
        console.error('[CorrelationRiskService] Failed to detect BTC levels:', error);
        return NO_LEVEL;
    }
};

export const calculateCorrelationRisk = async (symbol: string): Promise<CorrelationRiskResult> => {
    const coin = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
    // Bitcoin can't lag behind itself.
    if (coin.startsWith('BTC')) {
        return {
            btcDominance: await fetchBTCDominance(),
            btcDominanceTrend: await getBTCDominanceTrend(),
            btcAtMajorLevel: false,
            btcLevelType: 'none',
            btcLevelPrice: null,
            correlationRiskScore: 0,
            warnings: [],
        };
    }

    const [dominance, trend, level] = await Promise.all([
        fetchBTCDominance(),
        getBTCDominanceTrend(),
        findBtcLevel(),
    ]);
    const isRising = dominance !== null && trend === 'rising';

    let score = 0;
    const warnings: string[] = [];
    const addRisk = (points: number, warning: string): void => {
        score += points;
        warnings.push(warning);
    };

    if (level.type !== 'none') {
        addRisk(25, ` BTC at major ${level.type} ($${level.price?.toLocaleString()}). Potential for correlated move affecting ${coin}.`);
    }
    if (isRising) {
        addRisk(20, ` BTC dominance rising (${dominance.toFixed(1)}%). Alt performance may lag or underperform.`);
    }
    if (dominance !== null && dominance > 55) {
        addRisk(15, ` High BTC dominance environment (${dominance.toFixed(1)}%). Reduce alt exposure or tighten stops.`);
    }
    if (dominance !== null && dominance > 60) {
        addRisk(15, ` Extreme BTC dominance (${dominance.toFixed(1)}%). Consider waiting for BTC to consolidate before alt entries.`);
    }
    if (level.atResistance && isRising) {
        addRisk(10, ' Double risk: BTC at resistance + rising dominance. Alt longs especially risky.');
    }

    return {
        btcDominance: dominance,
        btcDominanceTrend: trend,
        btcAtMajorLevel: level.type !== 'none',
        btcLevelType: level.type,
        btcLevelPrice: level.price,
        correlationRiskScore: Math.min(100, score),
        warnings,
    };
};

/** The risk as text for the AI model. Empty when there is no risk and the dominance is known. */
export const generateCorrelationRiskPrompt = (risk: CorrelationRiskResult): string => {
    const isUnknown = risk.btcDominance === null || risk.btcDominanceTrend === 'unavailable';
    if (risk.correlationRiskScore === 0 && !isUnknown) return '';

    const dominance = risk.btcDominance === null ? 'unavailable' : `${risk.btcDominance.toFixed(1)}%`;
    const level = risk.btcAtMajorLevel ? `YES - ${risk.btcLevelType} at $${risk.btcLevelPrice?.toLocaleString()}` : 'No';
    const warnings = risk.warnings.length > 0
        ? `**Warnings:**\n${risk.warnings.map(warning => `- ${warning}\n`).join('')}`
        : '';

    return `
 **CORRELATION RISK ASSESSMENT** (Score: ${risk.correlationRiskScore}/100)

**BTC Dominance:** ${dominance} (${risk.btcDominanceTrend})
**BTC at Major Level:** ${level}

${warnings}
**INSTRUCTIONS:** Factor these correlation risks into your confidence assessment.
- If risk score > 50: Consider downgrading confidence by one level
- If risk score > 75: Strongly recommend "Avoid" or reduce position size
`;
};
