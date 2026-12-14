import { DeskToolCall, DeskToolContext } from '../types';
import { asString, asSymbol, liveFormingCandleOf, liveMarkForSymbolOf } from '../internal';
import { dataUnavailable } from '../../../../utils/harnessMarks';
import { fullKlineRow } from '../../../../utils/klineRows';
import { computeAtr14, evaluateChartDrawings } from '../../../trade/chartGeometry';
import { fetchMarkIndex, fetchOrderBookDepth } from '../../MarketDataService';
import { formatSpreadPct } from './marketHandlers';

export const runGetChartView = async (
    call: DeskToolCall,
    context: DeskToolContext,
    fallback: string,
): Promise<string> => {
    const sym = asSymbol(call.arguments.symbol, fallback);
    const ivl = String(call.arguments.interval || context.chartInterval || '15m');
    const ifRevision = asString(call.arguments.if_revision).trim();
    const includeCandles = call.arguments.include_candles === true;
    const snap = context.getChartSnapshot?.() ?? null;
    const snapMatches = !!snap
        && snap.symbol.toUpperCase() === sym.toUpperCase()
        && snap.interval === ivl;

    // Revision short-circuit: when `if_revision` matches the live
    // canvas revision on the same symbol+interval, skip exchange
    // fetches and return fresh liveMark + formingCandle so the
    // model still has current price context without re-sending the
    // full payload.
    if (ifRevision && snapMatches && snap?.revision && ifRevision === snap.revision) {
        const snapForming = snap.candles.length > 0 ? snap.candles[snap.candles.length - 1] : null;
        const forming = liveFormingCandleOf(context) ?? snapForming;
        return JSON.stringify({
            unchanged: true,
            revision: snap.revision,
            symbol: sym,
            interval: ivl,
            liveMark: liveMarkForSymbolOf(context, sym) ?? snap.markPrice,
            formingCandle: forming,
            checkedAt: new Date().toISOString(),
        }, null, 2);
    }

    // Compact structured live canvas view when the requested symbol
    // & interval match the mounted chart and the caller did not
    // explicitly ask for 60 raw exchange OHLCV bars.
    if (snapMatches && snap && snap.candles.length > 0 && !includeCandles) {
        const nowMs = Date.now();
        const evalCandles = snap.evalCandles && snap.evalCandles.length > 0 ? snap.evalCandles : snap.candles;
        const priceScaleMode = snap.priceScaleMode ?? 'normal';
        const markNow = liveMarkForSymbolOf(context, sym) ?? snap.markPrice;
        const atr14 = snap.atr14 ?? computeAtr14(evalCandles);
        const mergedDrawings = snap.drawings.length > 0 || snap.modelDrawings.length > 0
            ? [...snap.drawings, ...snap.modelDrawings]
            : (context.chartDrawings ?? []);
        const evaluated = evaluateChartDrawings(mergedDrawings, {
            symbol: sym,
            activeTf: ivl,
            candles: evalCandles,
            markPrice: markNow,
            priceScaleMode,
            atr14,
            nowMs,
        });
        const book = await fetchOrderBookDepth(sym).catch(() => null);
        const formingCandle = snap.candles[snap.candles.length - 1] ?? null;
        const lastClosedBar = evalCandles.length >= 2 ? evalCandles[evalCandles.length - 2] : null;
        return JSON.stringify({
            revision: snap.revision ?? null,
            symbol: sym,
            interval: ivl,
            priceScaleMode,
            liveMark: markNow,
            formingCandle,
            lastClosedBar,
            atr14,
            activeStudies: snap.activeStudies ?? {},
            visibleRange: snap.visibleRange ?? null,
            levels: snap.levels,
            orderBook: book ? {
                bestBid: book.bestBid,
                bestAsk: book.bestAsk,
                spreadPercent: book.spreadPercent,
                dominantSide: book.dominantSide,
                nearestBuyWall: book.buyWalls?.[0] ?? null,
                nearestSellWall: book.sellWalls?.[0] ?? null,
            } : null,
            userDrawings: evaluated.filter(d => d.origin === 'user'),
            agentDrawings: evaluated.filter(d => d.origin === 'agent'),
            recentCandles: snap.candles.slice(-15),
            checkedAt: new Date(nowMs).toISOString(),
        }, null, 2);
    }

    const { fetchKlinesTagged, spotMirrorSourceNote } = await import('../../KlineService');
    const [tagged, mi, book] = await Promise.all([
        fetchKlinesTagged(sym, ivl, 60, { noCache: true }),
        fetchMarkIndex(sym),
        fetchOrderBookDepth(sym).catch(() => null),
    ]);
    const klines = tagged.candles;
    if (klines.length === 0) {
        return dataUnavailable('get_chart_view', `no candles returned for ${sym} ${ivl}`, 'The source failed; do not infer an empty chart');
    }
    const sourceNote = spotMirrorSourceNote(tagged.source);
    const rows = klines.map(k => fullKlineRow(k)).join('\n');
    const bookLines: string[] = [];
    if (book) {
        bookLines.push(`Order book: best bid ${book.bestBid} · best ask ${book.bestAsk} · spread ${formatSpreadPct(book.spreadPercent)} · dominant side ${book.dominantSide}`);
        const fmtWall = (w: { price: number; usdValue?: number } | undefined): string | null =>
            w ? `${w.price}${w.usdValue ? ` ($${Math.round(w.usdValue / 1000)}k)` : ''}` : null;
        const buyWall = fmtWall(book.buyWalls?.[0]);
        const sellWall = fmtWall(book.sellWalls?.[0]);
        if (buyWall) bookLines.push(`Nearest buy wall: ${buyWall}`);
        if (sellWall) bookLines.push(`Nearest sell wall: ${sellWall}`);
    } else {
        bookLines.push('Order book unavailable (the depth fetch failed).');
    }
    const { describeDrawingsForModel } = await import('../../../trade/chartDrawings');
    const freshMark = liveMarkForSymbolOf(context, sym);
    const canvasMark = typeof freshMark === 'number'
        && Number.isFinite(freshMark)
        && freshMark > 0
        ? freshMark
        : null;
    const restMark = mi.available
        && Number.isFinite(mi.markPrice)
        && mi.markPrice > 0
        ? mi.markPrice
        : null;
    const markNow = canvasMark ?? restMark;
    const evalCandles = snapMatches && snap?.evalCandles?.length
        ? snap.evalCandles
        : klines.map(k => ({ time: Math.floor(k.time / 1000), open: k.open, high: k.high, low: k.low, close: k.close }));
    const drawingsPool = snapMatches && snap
        ? [...snap.drawings, ...snap.modelDrawings]
        : (context.chartDrawings ?? []);
    return [
        `CHART VIEW — ${sym} · ${ivl}${snapMatches && snap?.revision ? ` · rev=${snap.revision}` : ''} · scale=${snapMatches && snap?.priceScaleMode ? snap.priceScaleMode : 'normal'} · last ${klines.length} candles (oldest→newest)`,
        `Live mark price: ${markNow ?? 'unavailable'}`,
        ...(sourceNote ? [sourceNote] : []),
        context.chartLevels && context.chartLevels.length > 0
            ? `Levels drawn on the chart: ${context.chartLevels.map(l => `${l.label} ${l.price}`).join(' · ')}`
            : 'No verdict levels are drawn on the chart right now.',
        ...bookLines,
        describeDrawingsForModel(drawingsPool, { priceNow: markNow, nowMs: Date.now() }, {
            symbol: sym,
            activeTf: ivl,
            candles: evalCandles,
            markPrice: markNow,
            priceScaleMode: snapMatches && snap?.priceScaleMode ? snap.priceScaleMode : 'normal',
            atr14: snapMatches ? snap?.atr14 : undefined,
        }) || 'The user has not drawn any shapes on the chart.',
        rows,
    ].join('\n');
};

export const runGetChartStudies = async (
    call: DeskToolCall,
    context: DeskToolContext,
    fallback: string,
): Promise<string> => {
    const sym = asSymbol(call.arguments.symbol, fallback);
    const ivl = String(call.arguments.interval || context.chartInterval || '15m');
    const { fetchKlinesTagged, spotMirrorSourceNote } = await import('../../KlineService');
    // 300 bars, not 60: EMA(200) and Bollinger need the deeper
    // window to have warmed up at all, and a study that reads "—"
    // tells the model nothing.
    const tagged = await fetchKlinesTagged(sym, ivl, 300, { noCache: true });
    const klines = tagged.candles;
    if (klines.length === 0) {
        return dataUnavailable('get_chart_studies', `no candles returned for ${sym} ${ivl}`, 'The source failed; do not infer an empty chart');
    }
    const { readChartStudies, formatChartStudies } = await import('../../../trade/chartStudiesRead');
    const sourceNote = spotMirrorSourceNote(tagged.source);
    return [
        formatChartStudies(readChartStudies(klines, sym, ivl)),
        ...(sourceNote ? [sourceNote] : []),
    ].join('\n');
};
