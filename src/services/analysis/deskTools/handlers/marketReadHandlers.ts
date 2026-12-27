import { KLINE_INTERVALS_5M_TO_1D } from '../../../../utils/chartIntervals';
import { fetchHybridData } from '../../hybridPacket/fetchHybridData';
import { formatHybridPacket } from '../../hybridPacket/packetText';
import type { ProfileAnchor } from '../../marketTools';
import { rejectedResult } from '../toolResults';
import { asString, asSymbol, importMarketTools, liveMarkForSymbolOf } from '../internal';
import type { DeskToolBody, DeskToolCall, DeskToolContext, DeskToolHandlers, DeskToolResult } from '../types';
import { runAllTimeframes } from './allTimeframes';
import { runIndicators } from './indicatorStudies';
import { runKeyLevels } from './keyLevels';
import { PRICE_SNAPSHOT_INTERVALS, normalizePriceSnapshotInterval, runBtcContext, runDerivatives, runLiquidations, runOrderBook, runPriceSnapshot, runSession } from './marketLookups';
import { runWebSearch } from './webSearch';

async function readStructure(call: DeskToolCall, _context: DeskToolContext, fallback: string): Promise<DeskToolResult | DeskToolBody> {
    const content = await (await importMarketTools()).runStructureTool(
        call.name,
        asSymbol(call.arguments.symbol, fallback),
        (['5m', '15m', '1h', '4h'].includes(String(call.arguments.interval)) ? String(call.arguments.interval) : '1h'),
    );
    return { content };
}

/** Reads of one coin's market. */
export const marketReadTools: DeskToolHandlers = {
    async web_search(call, context) {
        return { content: await runWebSearch(asString(call.arguments.query), context.signal) };
    },

    async get_session_context() {
        return { content: runSession() };
    },

    async get_price_snapshot(call, _context, fallback) {
        const rawIvl = asString(call.arguments.interval, '1h');
        const normalizedIvl = normalizePriceSnapshotInterval(rawIvl);
        if (!normalizedIvl) {
            return rejectedResult(
                call,
                `get_price_snapshot rejected: unsupported interval "${rawIvl}". Supported intervals: ${PRICE_SNAPSHOT_INTERVALS.join(', ')}.`,
            );
        }
        const content = await runPriceSnapshot(
            asSymbol(call.arguments.symbol, fallback),
            normalizedIvl,
        );
        return { content };
    },

    async get_all_timeframes(call, context, fallback) {
        const content = await runAllTimeframes(
            asSymbol(call.arguments.symbol, fallback),
            liveMarkForSymbolOf(context, asSymbol(call.arguments.symbol, fallback)),
            { includeCandles: call.arguments.include_candles === true },
        );
        return { content };
    },

    async get_market_packet(call, _context, fallback) {
        const sym = asSymbol(call.arguments.symbol, fallback);
        const packet = await fetchHybridData(sym);
        // Without the live price: `executeDeskTool` adds that to every reply, so that a cached packet never shows an old
        // price as "now".
        return { content: formatHybridPacket(packet, { compact: true }) };
    },

    async get_indicators(call, _context, fallback) {
        const raw = (call.arguments as { studies?: unknown })?.studies;
        const studies = Array.isArray(raw) ? raw.filter((s): s is string => typeof s === 'string') : [];
        const content = await runIndicators(
            asSymbol(call.arguments.symbol, fallback),
            asString(call.arguments.interval, '1h'),
            studies,
        );
        return { content };
    },

    async get_key_levels(call, context, fallback) {
        const content = await runKeyLevels(
            asSymbol(call.arguments.symbol, fallback),
            String(call.arguments.interval || context.chartInterval || '1h'),
        );
        return { content };
    },

    async get_derivatives(call, _context, fallback) {
        return { content: await runDerivatives(asSymbol(call.arguments.symbol, fallback)) };
    },

    async derivatives_state(call, _context, fallback) {
        return { content: await (await importMarketTools()).runDerivativesStateTool(asSymbol(call.arguments.symbol, fallback)) };
    },

    async get_order_book(call, _context, fallback) {
        const notionalRaw = Number(call.arguments.notional_usd);
        const notionalUsd = Number.isFinite(notionalRaw) && notionalRaw > 0 ? notionalRaw : undefined;
        const sideRaw = asString(call.arguments.side, 'buy').toLowerCase();
        const obSide: 'buy' | 'sell' = sideRaw === 'sell' ? 'sell' : 'buy';
        return { content: await runOrderBook(asSymbol(call.arguments.symbol, fallback), notionalUsd, obSide) };
    },

    async get_liquidations(call, _context, fallback) {
        return { content: await runLiquidations(asSymbol(call.arguments.symbol, fallback)) };
    },

    async get_btc_context(call, _context, fallback) {
        return { content: await runBtcContext(asSymbol(call.arguments.symbol, fallback)) };
    },

    async btc_relative(call, _context, fallback) {
        const content = await (await importMarketTools()).runBtcRelativeTool(
            asSymbol(call.arguments.symbol, fallback),
            Math.min(100, Math.max(10, Number(call.arguments.window) || 30)),
        );
        return { content };
    },

    async volume_profile(call, _context, fallback) {
        const content = await (await importMarketTools()).runVolumeProfileTool(
            asSymbol(call.arguments.symbol, fallback),
            (['session', 'day', 'week', 'visible', 'swing', 'custom'].includes(String(call.arguments.anchor))
                ? String(call.arguments.anchor)
                : 'session') as ProfileAnchor,
            Number.isFinite(Number(call.arguments.bins)) ? Number(call.arguments.bins) : 48,
            Number.isFinite(Number(call.arguments.custom_time)) ? Number(call.arguments.custom_time) : undefined,
        );
        return { content };
    },

    async naked_pocs(call, _context, fallback) {
        const content = await (await importMarketTools()).runNakedPocsTool(
            asSymbol(call.arguments.symbol, fallback),
            String(call.arguments.granularity) === 'week' ? 'week' : 'day',
            Math.min(20, Math.max(1, Number(call.arguments.lookback) || 5)),
        );
        return { content };
    },

    async vwap(call, _context, fallback) {
        const content = await (await importMarketTools()).runVwapTool(
            asSymbol(call.arguments.symbol, fallback),
            // Passed on unchecked. The tool refuses an unknown anchor and lists the valid ones.
            asString(call.arguments.anchor, 'session_open'),
            Number.isFinite(Number(call.arguments.custom_time)) ? Number(call.arguments.custom_time) : undefined,
        );
        return { content };
    },

    async order_flow(call, _context, fallback) {
        const content = await (await importMarketTools()).runOrderFlowTool(
            asSymbol(call.arguments.symbol, fallback),
            (['5m', '15m', '1h'].includes(String(call.arguments.interval)) ? String(call.arguments.interval) : '15m'),
            Math.min(60, Math.max(6, Number(call.arguments.window) || 20)),
        );
        return { content };
    },

    async effort_vs_result(call, _context, fallback) {
        const content = await (await importMarketTools()).runEffortResultTool(
            asSymbol(call.arguments.symbol, fallback),
            (['15m', '1h', '4h'].includes(String(call.arguments.interval)) ? String(call.arguments.interval) : '1h'),
        );
        return { content };
    },

    async auction_state(call, _context, fallback) {
        return { content: await (await importMarketTools()).runAuctionStateTool(asSymbol(call.arguments.symbol, fallback)) };
    },

    async amt_auction_snapshot(call, context, fallback) {
        const { runAmtSnapshotTool } = await import('../../../trade/amtSnapshotTool');
        const content = await runAmtSnapshotTool(asSymbol(call.arguments.symbol, fallback), {
            tfSetup: asString(call.arguments.tf_setup) || undefined,
            tfTrigger: asString(call.arguments.tf_trigger) || undefined,
            trades: context.trades,
        });
        return { content };
    },

    async get_regime(call, _context, fallback) {
        const content = await (await importMarketTools()).runRegimeTool(
            asSymbol(call.arguments.symbol, fallback),
            (['15m', '1h', '4h', '1d'].includes(String(call.arguments.interval)) ? String(call.arguments.interval) : '1h'),
        );
        return { content };
    },

    swing_structure: readStructure,

    liquidity: readStructure,

    imbalances: readStructure,

    sr_zones: readStructure,

    wyckoff_events: readStructure,

    async divergences(call, context, fallback) {
        const tfArg = asString(call.arguments.interval) || context.chartInterval || '1h';
        const inds = Array.isArray(call.arguments.indicators)
            ? call.arguments.indicators.filter((x): x is 'rsi' | 'macd' | 'cvd' => x === 'rsi' || x === 'macd' || x === 'cvd')
            : undefined;
        const content = await (await importMarketTools()).runDivergencesTool(
            asSymbol(call.arguments.symbol, fallback),
            KLINE_INTERVALS_5M_TO_1D.includes(tfArg as never) ? tfArg : '1h',
            {
                ...(typeof call.arguments.pivotLeft === 'number' ? { pivotLeft: call.arguments.pivotLeft } : {}),
                ...(typeof call.arguments.pivotRight === 'number' ? { pivotRight: call.arguments.pivotRight } : {}),
                ...(inds && inds.length > 0 ? { indicators: inds } : {}),
            },
        );
        return { content };
    },

    async spot_vs_perp(call, context, fallback) {
        const tfArg = asString(call.arguments.interval) || context.chartInterval || '15m';
        const limitArg = typeof call.arguments.limit === 'number' ? call.arguments.limit : 60;
        const content = await (await importMarketTools()).runSpotVsPerpTool(
            asSymbol(call.arguments.symbol, fallback),
            KLINE_INTERVALS_5M_TO_1D.includes(tfArg as never) ? tfArg : '15m',
            limitArg,
        );
        return { content };
    },
};
