/** The packet's text on futures positioning, the order book, volume and the session. */
import { priceDecimals } from '../../../utils/formatters';
import { fundingCarrySnapshotLine } from '../../../utils/trustSurface';
import type { DerivativesData, LiquidationData, OrderBookData } from '../MarketDataService';
import { fmtChange, fmtMillions, mdTable, words, type Cell } from './markdown';
import type { HybridDataPacket } from './types';

const ratioCell = (ratio: number | null, reading: string): string =>
    ratio === null ? 'unavailable' : `${ratio.toFixed(2)} (${words(reading)})`;

const derivativesTable = (d: DerivativesData): string => mdTable(
    ['OI', 'OI 24h', 'L/S', 'Top trader', 'Taker', 'Overall', 'Score'],
    [[
        d.available === false || d.openInterestValue === null ? 'unavailable' : fmtMillions(d.openInterestValue),
        d.oiChange24h === null ? 'unavailable' : fmtChange(d.oiChange24h),
        ratioCell(d.longShortRatio.ratio, d.longShortRatio.sentiment),
        ratioCell(d.topTraderRatio.ratio, d.topTraderRatio.sentiment),
        ratioCell(d.takerBuySell.ratio, d.takerBuySell.pressure),
        words(d.overallSentiment),
        d.sentimentScore ?? 'unavailable',
    ]],
);

/** Over time: funding in a row, open interest and the futures premium. Empty when none of them was read. */
const positioningTrend = ({ fundingStreak, oiChangePct, oiHistory, basisRateNow }: DerivativesData): string => {
    if (!fundingStreak && !oiChangePct && !basisRateNow) return '';
    const parts: string[] = [];
    if (fundingStreak) {
        parts.push(fundingStreak > 0
            ? `funding ${fundingStreak} straight positive (longs paying — crowded long, squeeze risk)`
            : `funding ${-fundingStreak} straight negative (shorts paying — crowded short)`);
    }
    if (oiChangePct) {
        parts.push(`OI ${oiChangePct > 0 ? '+' : ''}${oiChangePct.toFixed(1)}% over ${oiHistory?.length ?? 0}h (${
            oiChangePct > 0 ? 'fresh money behind the move' : 'money leaving — weak/covering'})`);
    }
    if (basisRateNow && Math.abs(basisRateNow) > 0.0001) {
        parts.push(`basis ${(basisRateNow * 100).toFixed(2)}% (${
            Math.abs(basisRateNow) > 0.05 ? 'stretched — leverage crowded' : 'normal'})`);
    }
    return `Positioning trend: ${parts.join(' · ')}`;
};

const wallLine = (side: string, walls: OrderBookData['buyWalls']): string =>
    `${side} walls: ${walls.slice(0, 2).map(w => `$${w.price} (${fmtMillions(w.usdValue)})`).join(' · ') || 'none'}`;

const orderBookLines = (book: OrderBookData): string[] => [
    mdTable(
        ['Spread', 'Spread %', 'Bid 1%', 'Ask 1%', 'Imbalance', 'Dominant'],
        [[
            `$${book.spread.toFixed(priceDecimals(book.spread))}`,
            `${book.spreadPercent.toFixed(3)}%`,
            fmtMillions(book.bidDepth),
            fmtMillions(book.askDepth),
            `${(book.depthImbalance * 100).toFixed(1)}%`,
            book.dominantSide,
        ]],
    ),
    wallLine('Buy', book.buyWalls),
    wallLine('Sell', book.sellWalls),
];

/** Zeros here would read as a calm market, so a failed read says so instead. */
const liquidationLines = (l: LiquidationData): string => l.available === false
    ? '- N/A — source unavailable. Do NOT infer pressure or direction from this field.'
    : [
        `- Long Liquidations: ${fmtMillions(l.recentLongLiquidations)}`,
        `- Short Liquidations: ${fmtMillions(l.recentShortLiquidations)}`,
        `- Total: ${fmtMillions(l.totalRecentLiquidations)} (${l.liquidationPressure.toUpperCase()} pressure)`,
        `- Dominant: ${l.dominantLiquidations.toUpperCase()}`,
        `-  ${l.sentiment}`,
    ].join('\n');

export const positioningSection = (data: HybridDataPacket): string[] => [
    '### Derivatives / book / liquidations',
    derivativesTable(data.derivatives),
    positioningTrend(data.derivatives),
    ...orderBookLines(data.orderBook),
    'Liquidations (1h)',
    liquidationLines(data.liquidations),
    fundingCarrySnapshotLine(data.fundingRate),
];

export const volumeSection = ({ advancedVolume: volume, ichimoku, vwap, momentum }: HybridDataPacket): string[] => {
    const profile = volume.volumeProfile;
    const cloud = ichimoku['4h'];
    const bands = vwap['1h'];
    const momentumRow = (timeframe: '1h' | '4h', roc20: string): Cell[] => {
        const m = momentum[timeframe];
        return [
            timeframe, `${m.roc5}%`, `${m.roc10}%`, roc20, words(m.momentum), m.momentumScore,
            m.rsiDivergence || 'none', m.macdDivergence || 'none',
        ];
    };
    return [
        '### Volume / Ichimoku / VWAP / momentum',
        mdTable(
            ['RVOL', 'OBV', 'OBV div', 'CVD', 'POC', 'vs POC', 'VA', 'VA pos', 'Bias'],
            [[
                `${volume.relativeVolume}x (${volume.trend})`,
                volume.obvTrend,
                volume.obvDivergence,
                words(volume.cvdTrend),
                `$${profile.poc}`,
                profile.priceVsPOC,
                `$${profile.valueAreaLow}–$${profile.valueAreaHigh}`,
                profile.valueAreaPosition,
                volume.volumeWeightedBias,
            ]],
        ),
        mdTable(
            ['Ichimoku 4H', 'Cloud', 'Price vs cloud', 'TK', 'Cloud lo–hi'],
            [[words(cloud.signal), cloud.cloudColor, cloud.priceVsCloud, cloud.tkCross, `$${cloud.cloudBottom}–$${cloud.cloudTop}`]],
        ),
        mdTable(
            ['VWAP 1H', 'Position', '-2σ', '-1σ', '+1σ', '+2σ'],
            [[
                `$${bands.vwap}`, words(bands.pricePosition),
                `$${bands.lowerBand2}`, `$${bands.lowerBand1}`, `$${bands.upperBand1}`, `$${bands.upperBand2}`,
            ]],
        ),
        mdTable(
            ['TF', 'ROC5', 'ROC10', 'ROC20', 'State', 'Score', 'RSI div', 'MACD div'],
            [momentumRow('1h', `${momentum['1h'].roc20}%`), momentumRow('4h', '—')],
        ),
    ];
};

export const sessionSection = ({ session }: HybridDataPacket): string[] => [
    '### Session',
    mdTable(
        ['Session', 'UTC window', 'Mins in', 'Mins left', 'Kill zone', 'Vol expect', 'Condition', 'Day'],
        [[
            session.sessionName,
            `${session.sessionStart}–${session.sessionEnd}`,
            session.minutesIntoSession,
            session.minutesToSessionEnd,
            session.isKillZone ? `yes (${session.killZoneType})` : 'no',
            session.volatilityExpectation,
            session.suggestedAction,
            `${session.dayOfWeek}${session.isWeekend ? ' weekend' : ''}`,
        ]],
    ),
    session.warnings.length > 0 ? `Warnings: ${session.warnings.join('; ')}` : '',
];
