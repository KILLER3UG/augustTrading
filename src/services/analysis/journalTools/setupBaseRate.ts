/** `setup_base_rate`: how often a kind of trade worked for this trader. */
import type { LoggedTrade } from '../../../types/trade';
import { summarizeTrades, tradesOnSetup, regimeOf, regimeMatches, playbookOf } from '../../learning/pastTrades/setupRecord';
import { PLAYBOOK_IDS, asPlaybookId } from '../../../types/playbook';
import { wilsonInterval95 } from '../../signals/signalAccuracy';
import { filterTradesBySimulationMode, countSimulatedTrades, type SimulationStatsMode } from '../../tracking/paperExecution';
import { resultInR } from '../../learning/pastTrades/resultInR';
import { MIN_RATE_SAMPLE, journalEnvelope } from './envelope';
import { computeNEffective, stationaryBootstrapPValue } from './sampleEvidence';

/** The trade's result in R, from the best record there is. */
const tradeReturnR = (t: LoggedTrade): number => {
    if (typeof t.netR === 'number' && Number.isFinite(t.netR)) return t.netR;
    if (typeof t.realizedR === 'number' && Number.isFinite(t.realizedR)) return t.realizedR;
    if (typeof t.rMultiple === 'number' && Number.isFinite(t.rMultiple)) return t.rMultiple;
    const calc = resultInR(t);
    if (typeof calc === 'number' && Number.isFinite(calc)) return calc;
    return t.outcome === 'WIN' ? 1 : -1;
};

/** When each trade was open. Rows that carry no times at all are treated as separate trades. */
const buildMatchedTradeWindows = (matched: LoggedTrade[]): Array<{ emittedAt: number; resolvedAt: number }> => {
    const raw = matched.map((t) => {
        const anyT = t as unknown as { emittedAt?: number; resolvedAt?: number };
        const hasExplicitWindow = (typeof anyT.emittedAt === 'number' && Number.isFinite(anyT.emittedAt))
            || (typeof anyT.resolvedAt === 'number' && Number.isFinite(anyT.resolvedAt))
            || Boolean(t.outcomeResolvedAt)
            || (typeof t.resolutionRecord?.timeToResolutionMs === 'number' && Number.isFinite(t.resolutionRecord.timeToResolutionMs));
        const endMs = typeof anyT.resolvedAt === 'number' && Number.isFinite(anyT.resolvedAt)
            ? anyT.resolvedAt
            : Date.parse(t.outcomeResolvedAt ?? t.timestamp ?? t.decidedAt ?? '');
        const startMs = typeof anyT.emittedAt === 'number' && Number.isFinite(anyT.emittedAt)
            ? anyT.emittedAt
            : t.outcomeResolvedAt
                ? Date.parse(t.decidedAt ?? t.analysis?.createdAt ?? t.timestamp ?? t.outcomeResolvedAt)
                : (typeof t.resolutionRecord?.timeToResolutionMs === 'number' && Number.isFinite(t.resolutionRecord.timeToResolutionMs) && Number.isFinite(endMs))
                    ? endMs - Math.max(0, t.resolutionRecord.timeToResolutionMs)
                    : endMs;
        return {
            emittedAt: Number.isFinite(startMs) ? Math.min(startMs, Number.isFinite(endMs) ? endMs : startMs) : NaN,
            resolvedAt: Number.isFinite(endMs) ? Math.max(endMs, Number.isFinite(startMs) ? startMs : endMs) : NaN,
            hasExplicitWindow,
        };
    });
    const anyExplicit = raw.some(r => r.hasExplicitWindow);
    const uniqueStarts = new Set(raw.map(r => r.emittedAt).filter(Number.isFinite));
    if (!anyExplicit && uniqueStarts.size <= 1) {
        const base = uniqueStarts.size === 1 ? [...uniqueStarts][0] : 1_700_000_000_000;
        return raw.map((_, idx) => ({ emittedAt: base + idx * 10_000, resolvedAt: base + idx * 10_000 + 5_000 }));
    }
    return raw.map(({ emittedAt, resolvedAt }) => ({ emittedAt, resolvedAt }));
};

/** `get_regime` ends its id with a bar count (`trend:normal:100`). Journal rows have none, so it would match nothing. */
export const normaliseRegimeQuery = (raw: string): string => {
    const parts = raw.trim().toLowerCase().split(':').map(s => s.trim()).filter(Boolean);
    if (parts.length > 2 && /^\d+$/.test(parts[parts.length - 1])) parts.pop();
    return parts.join(':');
};

export interface SetupBaseRateParams {
    coin?: string;
    direction?: 'Long' | 'Short';
    family?: string;
    /** All or part of a regime id, such as `range:compressed` or `compressed`. Rows without one are left out and counted. */
    regime?: string;
    /** Only plans that followed this `scan_playbooks` detector. */
    playbook?: string;
    /** Real trades only, unless this says otherwise. */
    simulationMode?: SimulationStatsMode;
    /** When finished signals ran, used instead of the trades' own times. */
    signalWindows?: Array<{ emittedAt: number; resolvedAt: number }>;
    /** Their results in R. */
    entryReturns?: number[];
}

/** The win rate, average result and 95% range over this trader's own rows. Without a regime it covers all of them, and
 *  the answer says so. */
export const runSetupBaseRateTool = (
    trades: LoggedTrade[],
    params: SetupBaseRateParams,
    asofMs: number = Date.now(),
): string => {
    const tool = 'setup_base_rate';
    const notes: string[] = [
        'source: the trader\'s logged journal rows (the same rows get_trade_log reads)',
        'regime comes from the O-46 decision snapshot; playbook from the scan_playbooks tag present_trade stamped — a row without the tag is excluded, never guessed',
    ];
    const make = journalEnvelope({
        tool,
        asofMs,
        symbol: params.coin ?? '(all)',
        params: {
            coin: params.coin ?? null,
            direction: params.direction ?? null,
            family: params.family ?? null,
            regime: params.regime ?? null,
            playbook: params.playbook ?? null,
            simulationMode: params.simulationMode ?? null,
        } as Record<string, unknown>,
        barsUsed: (trades ?? []).length,
        notes,
        withCheckedAt: true,
        requiresValues: true,
    });

    const simMode = params.simulationMode ?? 'real';
    const simulatedExcluded = simMode === 'real' ? countSimulatedTrades(trades) : 0;
    const rows = filterTradesBySimulationMode(trades, simMode);
    if (simulatedExcluded > 0) {
        notes.push(`Simulated excluded (${simulatedExcluded})`);
    }
    if (rows.length === 0) {
        return make(null, '', simulatedExcluded > 0
            ? `the journal has no real rows yet (${simulatedExcluded} simulated row(s) excluded from real stats)`
            : 'the journal has no rows yet — nothing to measure a base rate on');
    }
    // A mistyped detector would match nothing and read as "no trades".
    const requestedPlaybook = params.playbook !== undefined ? asPlaybookId(params.playbook) : null;
    if (params.playbook !== undefined && !requestedPlaybook) {
        return make(null, '', `"${String(params.playbook)}" is not a scan_playbooks detector id — known ids: ${PLAYBOOK_IDS.join(', ')}`);
    }
    const playbook = requestedPlaybook ?? undefined;
    const regime = typeof params.regime === 'string' && params.regime.trim()
        ? normaliseRegimeQuery(params.regime)
        : undefined;

    const considered = tradesOnSetup(rows, { coin: params.coin, direction: params.direction, family: params.family, simulationMode: simMode });
    const withRegime = considered.filter(t => regimeOf(t) !== null).length;
    const withPlaybook = considered.filter(t => playbookOf(t) !== null).length;
    const matchingRegime = regime
        ? considered.filter(t => { const id = regimeOf(t); return id !== null && regimeMatches(id, regime); }).length
        : null;
    const matchingPlaybook = playbook ? considered.filter(t => playbookOf(t) === playbook).length : null;

    const matched = considered.filter(t => {
        if (regime) {
            const recorded = regimeOf(t);
            if (!recorded || !regimeMatches(recorded, regime)) return false;
        }
        if (playbook) {
            const recorded = playbookOf(t);
            if (!recorded || recorded !== playbook.toLowerCase()) return false;
        }
        return true;
    });
    const stats = summarizeTrades(matched);
    if (!stats || stats.sample < MIN_RATE_SAMPLE || stats.winRate === null) {
        const bucket = [
            regime ? ` in regime ${regime}` : '',
            playbook ? ` tagged ${playbook}` : '',
        ].join('');
        const coverage = [
            regime ? `${matchingRegime} of ${considered.length} considered closed row(s) match this regime, ${withRegime} carry any regime` : null,
            playbook ? `${matchingPlaybook} of ${considered.length} considered closed row(s) are tagged ${playbook}, ${withPlaybook} carry any tag` : null,
        ].filter((s): s is string => s !== null).join('; ');
        return make(null, '', `sample too thin: ${stats?.sample ?? 0} matching closed rows${bucket} (need ≥${MIN_RATE_SAMPLE}) — no base rate is quoted${coverage ? `; ${coverage}` : ''}`);
    }
    // Judged by the number of separate trades.
    const matchedWindows = buildMatchedTradeWindows(matched);
    const matchedReturns = matched.map(tradeReturnR);
    const activeWindows = params.signalWindows && params.signalWindows.length > 0
        ? params.signalWindows
        : matchedWindows;
    const uniqueness = computeNEffective(activeWindows);
    if (uniqueness.nEffective < MIN_RATE_SAMPLE) {
        return make(null, '', `sample uniqueness too thin: ${uniqueness.rawN} resolved signal(s) overlap into nEffective ${uniqueness.nEffective} (need ≥ ${MIN_RATE_SAMPLE} effective) — no base rate is quoted`);
    }
    const activeReturns = (() => {
        const targetLen = activeWindows.length;
        if (params.entryReturns && params.entryReturns.length > 0) {
            const finite = params.entryReturns.filter(r => Number.isFinite(r));
            if (finite.length >= targetLen) return finite.slice(0, targetLen);
            return [...finite, ...matchedReturns].slice(0, targetLen);
        }
        return matchedReturns.slice(0, targetLen);
    })();
    const significance = stationaryBootstrapPValue(activeReturns, { seed: asofMs, nEffective: uniqueness.nEffective });
    const winRate = stats.winRate;
    const ci = wilsonInterval95(stats.wins, stats.sample);
    const scope = [
        regime ? `regime ${regime}` : null,
        playbook ? `playbook ${playbook}` : null,
    ].filter((s): s is string => s !== null).join(' + ');
    const values = {
        setup: {
            coin: params.coin ?? '(any)',
            direction: params.direction ?? '(any)',
            family: params.family ?? '(any)',
            regime: regime ?? '(any)',
            playbook: playbook ?? '(any)',
        },
        sample: stats.sample,
        wins: stats.wins,
        losses: stats.losses,
        // In percent, like get_setup_history_stats.
        win_rate: stats.winRate !== null ? Math.round(stats.winRate * 10000) / 100 : null,
        wilson_95: ci ? { low: Math.round(ci.low * 100000) / 1000, high: Math.round(ci.high * 100000) / 1000 } : null,
        avg_r: stats.avgR,
        min_sample: MIN_RATE_SAMPLE,
        last_outcome: stats.lastOutcome,
        last_date: stats.lastDate,
        worst_lesson: stats.lastLesson,
        regime_conditioned: regime !== undefined,
        playbook_conditioned: playbook !== undefined,
        simulated_excluded: simulatedExcluded,
        simulation_mode: simMode,
        sample_uniqueness: uniqueness,
        entry_significance: significance,
        coverage: { considered: considered.length, with_regime: withRegime, with_playbook: withPlaybook },
    };
    const avg = stats.avgR !== null ? `${stats.avgR.toFixed(2)}R` : 'R n/a';
    return make(
        values,
        `${stats.wins}W/${stats.losses}L over ${stats.sample}${scope ? ` in ${scope}` : ' (blended across recorded regimes)'} (${(winRate * 100).toFixed(0)}%, Wilson 95% ${ci ? `${(ci.low * 100).toFixed(0)}–${(ci.high * 100).toFixed(0)}%` : 'n/a'}), avg ${avg}`,
    );
};
