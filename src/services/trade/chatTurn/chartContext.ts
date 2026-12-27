/** The chart context block a dock message carries. */

import { fetchHybridData } from '../../analysis/hybridPacket/fetchHybridData';
import { formatHybridPacket } from '../../analysis/hybridPacket/packetText';
import { buildTier0UserTurnContext, buildTradeChatContext, describeChartSnapshotForModel } from '../tradeChatContext';
import { describeDrawingsForModel } from '../chartDrawings';
import { computeAtr14, computeChartRevision, evaluateChartDrawings } from '../chartGeometry';
import * as levelWatch from '../levelWatchService';
import { describePlanForModel } from '../tradePlanLevels';
import * as watchService from '../watchService';
import { describeWatchesForModel } from '../chartTriggers';
import * as chatStore from '../chatStore';
import type { ChatTurnRunnerDeps } from './runnerDeps';

/** How long a fetched market packet is reused for the same symbol. Short, because the market moves. */
const PACKET_CACHE_MS = 8_000;
const packetCache = new Map<string, { markdown: string; atMs: number }>();
/** Test hook: drop cached packets so a test can observe the fetch. */
export const __clearPacketCacheForTests = (): void => packetCache.clear();

/** Describe the chart for the model, to ride inside the latest user message (never the system prompt,
 *  which must stay cacheable).
 *
 *  With a live canvas this is a compact manifest read from it. Without one it is the REST market
 *  packet, which is far longer. `forSid` is the chat asking: the composer's "context at" stamp only
 *  moves when that chat is on screen. */
export const buildContextBlock = async (deps: ChatTurnRunnerDeps, forSid?: string): Promise<string> => {
    const { symbol, interval, allDrawings, trades, getChartSnapshot, provider, setContextAt } = deps;
    const nowMs = Date.now();
    const snap = getChartSnapshot?.() ?? null;
    const plansBlock = [
        ...levelWatch.getArmedPlans()
            .filter(p => p.symbol === symbol)
            .map(p => describePlanForModel(p, levelWatch.firedLevelsFor(p.planId))),
        describeWatchesForModel(watchService.list(), nowMs),
        (await import('../triggerService')).describeTriggersForModel(nowMs),
        (await import('../backgroundTasks')).describeTasksForModel(undefined, nowMs),
    ].filter(Boolean).join('\n\n');
    const liveMarkPrice = snap?.markPrice ?? null;
    const snapCandles = snap?.candles ?? [];
    const formingCandle = snapCandles.length > 0 ? snapCandles[snapCandles.length - 1] : null;
    const { diagnosisBriefBlock } = await import('../../tracking/diagnosisBrief');
    const postMortemBrief = await diagnosisBriefBlock(symbol);
    const indexDeltaNote = deps.getIndexDeltaNote?.() ?? '';

    if (snap && snapCandles.length > 0) {
        const evalCandles = snap.evalCandles && snap.evalCandles.length > 0 ? snap.evalCandles : snapCandles;
        const lastClosedBar = evalCandles.length >= 2 ? evalCandles[evalCandles.length - 2] : null;
        const priceScaleMode = snap.priceScaleMode ?? 'normal';
        const atr14 = snap.atr14 ?? computeAtr14(evalCandles);
        const activeStudies = snap.activeStudies ?? {};
        const mergedDrawings = snap.drawings.length > 0 || snap.modelDrawings.length > 0
            ? [...snap.drawings, ...snap.modelDrawings]
            : allDrawings;
        const evaluatedDrawings = evaluateChartDrawings(mergedDrawings, {
            symbol,
            activeTf: interval,
            candles: evalCandles,
            markPrice: liveMarkPrice,
            priceScaleMode,
            atr14,
            nowMs,
        });
        const revision = snap.revision ?? computeChartRevision({
            symbol,
            interval,
            priceScaleMode,
            lastClosedBarTime: lastClosedBar?.time ?? null,
            visibleRange: snap.visibleRange ?? null,
            activeStudies,
            drawings: mergedDrawings,
        });
        if (!forSid || chatStore.getActiveId() === forSid) {
            setContextAt(snap.capturedAt || nowMs);
        }
        return buildTier0UserTurnContext({
            symbol,
            interval,
            priceScaleMode,
            revision,
            capturedAtMs: snap.capturedAt || nowMs,
            liveMark: liveMarkPrice,
            formingCandle,
            lastClosedBar,
            atr14,
            activeStudies,
            visibleRange: snap.visibleRange ?? null,
            levels: snap.levels,
            evaluatedDrawings,
            plansDescription: plansBlock,
            postMortemBrief,
            indexDeltaNote,
            currentTradeCount: trades.length,
            nowMs,
        });
    }

    const onScreen = snap ? describeChartSnapshotForModel(snap) : '';
    const drawingsDescription = describeDrawingsForModel(allDrawings, { priceNow: liveMarkPrice, nowMs });
    const cached = packetCache.get(symbol);
    if (cached && nowMs - cached.atMs < PACKET_CACHE_MS) {
        return buildTradeChatContext({ symbol, interval, contextWindowTokens: provider?.contextWindowTokens, packetMarkdown: cached.markdown, fetchedAtMs: cached.atMs, drawingsDescription, onScreenDescription: onScreen, plansDescription: plansBlock, postMortemBrief, liveMarkPrice, formingCandle, currentTradeCount: trades.length });
    }
    try {
        const packet = await fetchHybridData(symbol);
        const markdown = formatHybridPacket(packet, { compact: true });
        const atMs = Date.now();
        if (!forSid || chatStore.getActiveId() === forSid) {
            setContextAt(atMs);
        }
        packetCache.set(symbol, { markdown, atMs });
        return buildTradeChatContext({ symbol, interval, contextWindowTokens: provider?.contextWindowTokens, packetMarkdown: markdown, fetchedAtMs: atMs, drawingsDescription, onScreenDescription: onScreen, plansDescription: plansBlock, postMortemBrief, liveMarkPrice, formingCandle, currentTradeCount: trades.length });
    } catch {
        return buildTradeChatContext({ symbol, interval, contextWindowTokens: provider?.contextWindowTokens, packetMarkdown: '', fetchedAtMs: Date.now(), drawingsDescription, onScreenDescription: onScreen, plansDescription: plansBlock, postMortemBrief, liveMarkPrice, formingCandle, currentTradeCount: trades.length });
    }
};
