import { normalizeSymbol } from '../MarketDataService';
import { failedIbExtension, initialBalance, vaRotationSetup } from '../../market/auctionCore';
import { detectDivergences, type DivergenceIndicator } from '../../market/divergenceCore';
import { flowEvents } from '../../market/orderFlowCore';
import { scanPlaybooks, type PlaybookContext } from '../../market/playbooksCore';
import { regimeRead } from '../../market/regimeCore';
import { UTC_DAY_MS, utcDayStart } from '../../market/sessionConvention';
import { isSupportedReplaySetup, REPLAY_SUPPORTED_SETUPS, type SetupReplayInput } from '../../market/setupReplayCore';
import { atr14 } from '../../market/structure/candles';
import { readStructure } from '../../market/swingStructureCore';
import { computeVwap, vwapPosition } from '../../market/vwapCore';
import { readWyckoff } from '../../market/wyckoffCore';
import { readSrZones } from '../../market/zonesCore';
import { buildVolumeProfile, runSetupReplay } from '../../trade/rustQuantBridge';
import { recordCachedReplayStats } from '../../trade/scopedRulesRuntime';
import type { Kline } from '../../../types/message';
import { fetchRange, fetchRecentCandles } from './closedCandles';
import { readLiquidityLevels } from './liquidityLevels';
import { answer, atrsBetween, fetchFailed, FUTURES_VENUE, refuse, type ToolCall } from './toolAnswer';

/** Named setups: `scan_playbooks` finds them now, `setup_replay` tests one on past candles, and `divergences`. */

/** The part of the playbook scan about the UTC day, always on 5-minute candles. */
const readDay = async (symbol: string, candles: Kline[], last: number, asofMs: number) => {
    const day = utcDayStart(asofMs);
    const [today, yesterday] = await Promise.all([
        fetchRange(symbol, '5m', day, asofMs),
        fetchRange(symbol, '5m', day - UTC_DAY_MS, day),
    ]);
    const atr = atr14(today.length >= 20 ? today : candles);
    const ib = initialBalance(today, yesterday, atr, asofMs);
    const vwap = computeVwap(today);
    const position = vwap && vwapPosition(vwap, today, last);
    return {
        ib,
        failedExtension: ib && failedIbExtension(today, ib, atr, asofMs),
        rotation: vaRotationSetup(today, await buildVolumeProfile(yesterday, { bins: 48 }), asofMs),
        dayOpen: today[0]?.open ?? null,
        profile: await buildVolumeProfile(today, { bins: 48 }),
        sessionVwap: vwap && position ? { vwap, position } : null,
    };
};

export const runPlaybooksTool = async (
    symbolInput: string,
    tf: string = '1h',
    asofMs: number = Date.now(),
): Promise<string> => {
    const symbol = normalizeSymbol(symbolInput);
    const call: ToolCall = {
        tool: 'scan_playbooks', asof: asofMs, symbol, tf, params: {}, evidence: 'documented',
        notes: [FUTURES_VENUE, 'detectors tag a setup with evidence — they never size a trade or veto one'],
    };
    try {
        const candles = await fetchRecentCandles(symbol, tf, 220, asofMs);
        const atr = atr14(candles);
        if (candles.length < 40 || !(atr > 0)) {
            return refuse(call, candles.length, `need ≥40 closed candles and a measurable ATR on ${tf}`);
        }
        const last = candles[candles.length - 1].close;
        const regime = regimeRead(candles);
        const day = await readDay(symbol, candles, last, asofMs);
        const context: PlaybookContext = {
            candles,
            atr,
            regime,
            structure: readStructure(candles),
            wyckoff: readWyckoff(candles, atr),
            flow: flowEvents(candles, atr, 60),
            sweeps: readLiquidityLevels(candles, atr).sweeps,
            ...day,
            keyLevels: [
                ...(day.profile ? [day.profile.poc] : []),
                ...(readSrZones(candles, atr)?.zones ?? []).slice(0, 3).flatMap(zone => [zone.top, zone.bottom]),
            ],
        };
        const matches = scanPlaybooks(context);
        const first = matches[0];
        return answer(call, candles.length, {
            values: {
                matches: matches.map(m => ({
                    playbook: m.playbook,
                    side: m.side,
                    confidence: m.confidence,
                    invalidation: m.invalidation,
                    invalidation_atr: m.invalidation !== null ? atrsBetween(m.invalidation, last, atr) : null,
                    evidence: m.evidence,
                    evidence_level: m.evidence_level,
                    applies_in: m.applies_in,
                })),
                regime_now: regime && { direction: regime.direction, volatility: regime.volatility, regime_id: regime.regimeId },
                note: 'a match is a TAG with receipts — quote its evidence, verify with the underlying tools, and apply the trader\'s own rules',
            },
            summary: first
                ? `${matches.length} playbook match(es); first: ${first.playbook} ${first.side} (${first.confidence})`
                : 'no playbook matches on this tape — that is a reading, not a failure',
        });
    } catch (error) {
        return fetchFailed(call, error);
    }
};

// ── setup_replay ────────────────────────────────────────────────────────────

interface SetupReplayParams {
    setup: string;
    direction?: 'Long' | 'Short' | 'both';
    lookbackBars?: number;
    stopAtrMult?: number;
    targetR?: number;
    maxHoldBars?: number;
}

export const runSetupReplayTool = async (
    symbolInput: string,
    tf: string = '1h',
    params: SetupReplayParams,
    asofMs: number = Date.now(),
): Promise<{ ok: boolean; content: string }> => {
    const symbol = normalizeSymbol(symbolInput);
    const setup = (params.setup ?? '').trim().toLowerCase();
    if (!isSupportedReplaySetup(setup)) {
        return {
            ok: false,
            content: JSON.stringify({
                ok: false,
                error: 'unknown_setup',
                message: `Unknown setup "${params.setup}".`,
                supportedSetups: REPLAY_SUPPORTED_SETUPS,
            }),
        };
    }
    const lookbackBars = Math.min(1000, Math.max(200, Math.round(params.lookbackBars ?? 500)));
    const input: SetupReplayInput = {
        symbol,
        interval: tf,
        setup,
        direction: params.direction ?? 'both',
        lookbackBars,
        stopAtrMult: params.stopAtrMult,
        targetR: params.targetR,
        maxHoldBars: params.maxHoldBars,
    };
    const call: ToolCall = {
        tool: 'setup_replay', asof: asofMs, symbol, tf, params: { ...input }, evidence: 'documented',
        notes: [
            FUTURES_VENUE,
            'zero-lookahead causal replay; next-bar open entry; stop-first intrabar resolution; taker fee drag subtracted from netR',
        ],
    };
    try {
        const candles = await fetchRecentCandles(symbol, tf, lookbackBars, asofMs);
        const result = await runSetupReplay(candles, input);
        if (!result.ok) {
            return { ok: false, content: answer(call, candles.length, { values: result, summary: '', reason: result.message }) };
        }
        const { sampleCount, winRate, netExpectancyR: netR } = result;
        recordCachedReplayStats(symbol, { sampleCount, winRate, expectancyR: netR }, asofMs);
        const winText = winRate !== null ? `${Math.round(winRate * 100)}%` : 'n/a';
        const netText = netR !== null ? `${netR >= 0 ? '+' : ''}${netR}R` : 'n/a';
        return {
            ok: true,
            content: answer(call, result.barsScanned, {
                values: result,
                summary: `${result.setup} on ${symbol} ${tf} (${result.barsScanned} bars): N=${sampleCount}, WR ${winText}, net expectancy ${netText}${result.sufficientSample ? '' : ' [THIN SAMPLE < 5]'}`,
            }),
        };
    } catch (error) {
        return { ok: false, content: fetchFailed(call, error) };
    }
};

// ── divergences ─────────────────────────────────────────────────────────────

export const runDivergencesTool = async (
    symbolInput: string,
    tf: string = '1h',
    options: { pivotLeft?: number; pivotRight?: number; indicators?: DivergenceIndicator[] } = {},
    asofMs: number = Date.now(),
): Promise<string> => {
    const symbol = normalizeSymbol(symbolInput);
    const call: ToolCall = {
        tool: 'divergences', asof: asofMs, symbol, tf, params: { ...options }, evidence: 'structural',
        notes: [
            FUTURES_VENUE,
            'non-repainting confirmed pivots only (forming candle and trailing pivotRight bars excluded); pivot times in Unix seconds for chartDrawings',
        ],
    };
    try {
        const candles = await fetchRecentCandles(symbol, tf, 240, asofMs);
        if (candles.length < 30) {
            return refuse(call, candles.length, `need ≥30 closed candles on ${tf} (got ${candles.length})`);
        }
        // The open candle is already gone, so another one must not be taken off.
        const read = detectDivergences(candles, { symbol, interval: tf, ...options, excludeFormingCandle: false });
        const newest = read.divergences[0];
        return answer(call, read.barsAnalyzed, {
            params: { pivotLeft: read.pivotLeft, pivotRight: read.pivotRight },
            values: read,
            summary: newest
                ? `${read.divergences.length} confirmed divergence(s) on ${tf}; freshest: ${newest.indicator.toUpperCase()} ${newest.kind.replace(/_/g, ' ')} (${newest.barsAgo} bars ago)`
                : `no confirmed divergences on ${tf} (${read.barsAnalyzed} closed bars scanned)`,
        });
    } catch (error) {
        return fetchFailed(call, error);
    }
};
