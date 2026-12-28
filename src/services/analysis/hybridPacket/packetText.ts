/** Writes the packet as the text an AI model reads. */
import { DATA_UNAVAILABLE_PREFIX } from '../../../utils/harnessMarks';
import { formatHtfPhaseBlock } from '../../../utils/htfPhase';
import { formatMtfPremiumDiscountLine } from '../../market/structure/rangePosition';
import { generateChartPromptInjection } from '../NumericChartService';
import { positioningSection, sessionSection, volumeSection } from './flowSections';
import { fmtChange, fmtMillions, mdTable } from './markdown';
import { patternSection } from './patternSections';
import {
    adxRule, indicatorSection, keyLevelSection, periodSection, regimeSection, structureSection,
} from './trendSections';
import type { HybridDataPacket } from './types';

const MINUTE_MS = 60_000;

const describeSource = (dataTimestamp: string): string => {
    const ageMs = Date.now() - new Date(dataTimestamp).getTime();
    if (!Number.isFinite(ageMs)) return 'Binance · age UNKNOWN — verify vs live price';
    // Seconds at first: "0m ago" would read as live.
    const age = ageMs < 2 * MINUTE_MS
        ? `${Math.max(0, Math.round(ageMs / 1000))}s`
        : `${Math.round(ageMs / MINUTE_MS)}m`;
    return ageMs <= 10 * MINUTE_MS ? `Binance · ${age} ago` : `Binance · STALE ${age} — verify vs live price`;
};

const headerSection = (data: HybridDataPacket): string[] => {
    const { marketData, fundingRate, dataQuality } = data;
    const funding = fundingRate === null ? `${DATA_UNAVAILABLE_PREFIX} no funding data` : (fundingRate * 100).toFixed(4);
    return [
        '## Hybrid market packet — REST snapshot (cross-check against the live chart mark)',
        `This packet is calculated from REST ticker/kline data and can lag the chart by seconds. The chart's websocket mark (when supplied in the live price stamp or get_chart_view) is current and wins; treat any gap as snapshot age or perp basis, never as a fresh move. Before stating ANY price or indicator value, check it against the live mark first, then this packet.`,
        'PRICE KINDS: the `Last (ticker)` column below is the last TRADED price from the 24h ticker; the live stamp is the perpetual MARK price. Those are different quantities — a few dollars between them is basis, not a move, and neither is evidence of direction on its own.',
        // First, because a small model gets the packet cut from the end, and these decide whether to trade at all.
        formatHtfPhaseBlock(data.htfBarState),
        formatMtfPremiumDiscountLine(data.mtfPremiumDiscount),
        mdTable(
            ['Symbol', 'Last (ticker)', '24h', 'High', 'Low', 'Vol 24h', 'Funding', 'Age', 'Quality'],
            [[
                data.symbol,
                `$${marketData.currentPrice}`,
                fmtChange(marketData.priceChangePercent24h),
                `$${marketData.price24hHigh}`,
                `$${marketData.price24hLow}`,
                fmtMillions(marketData.volume24h),
                `${funding}% (${data.fundingRateSentiment})`,
                describeSource(data.dataTimestamp),
                dataQuality.status === 'degraded'
                    ? `degraded (missing: ${dataQuality.unavailableSources.join(', ')})`
                    : 'complete',
            ]],
        ),
    ];
};

/** Without the third rule, models answer the trader with raw rows of these tables. */
const rulesSection = ({ regime, indicators, advancedVolume }: HybridDataPacket): string[] => [
    '### Read rules',
    '- Numbers above are code-calculated. Cite a table cell when you name a level.',
    '- A value you cannot trace to a cell here must be labeled as your own estimate — an untraceable number stated as fact is a hallucination, not analysis.',
    `- These tables are your INPUT, not the trader's output. Never paste a row back in pipe form ("R1 | 86879 | pivot resistance") and never wrap this packet's tables in a code fence. Say the price in a sentence with the reason it matters, or list it as price + why.`,
    `- ADX regime is authoritative vs the chart-structure table. ${adxRule(regime)}`,
    `- 1H ATR for stops: $${indicators['1h'].atr}. Volume: ${advancedVolume.trend}. OBV divergence: ${advancedVolume.obvDivergence}.`,
];

/** `compact` leaves out the candle prices, the candle summary and the chart described in words. */
export const formatHybridPacket = (data: HybridDataPacket, { compact = false } = {}): string => {
    const charts = data.chartRepresentation;
    return [
        ...headerSection(data),
        ...regimeSection(data),
        ...indicatorSection(data),
        ...keyLevelSection(data),
        ...periodSection(data),
        ...structureSection(data),
        ...positioningSection(data),
        ...volumeSection(data),
        ...sessionSection(data),
        ...patternSection(data, compact),
        ...rulesSection(data),
        compact ? '' : generateChartPromptInjection(charts['15m'], charts['1h'], charts['4h'], charts['1d']),
    ].filter(Boolean).join('\n\n');
};
