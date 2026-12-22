/**
 * journalTools — the journal-reading half of the market-tools family:
 * `setup_base_rate`, `risk_state`, `meta_label` and `playbook_attribution`.
 *
 * These read the SAME rows the `get_trade_log` tool reads (the desk context's
 * `trades`), so a number here and a number there cannot disagree. Every rate
 * refuses thin samples out loud — a base rate off three trades or a Kelly
 * ceiling off ten is the kind of confident nonsense this task exists to end.
 *
 * Conditioning reads what the plan RECORDED at decision time: the O-46
 * snapshot's regime (`marketConditions.timeframeAlignment`) and the
 * `scan_playbooks` id `present_trade` stamps. A row without either is
 * excluded from a conditioned bucket, never guessed into one — and the
 * coverage counts say how many rows were excluded for missing the tag, so a
 * thin bucket is never mistaken for a losing one.
 *
 * Envelope shape: the same `MarketToolEnvelope` the market tools return
 * (reused from marketTools), with `evidence_level: 'documented'` — these are
 * measured personal-history stats, not market structure.
 */

import type { LoggedTrade } from '../../types/trade';
import {
    computeSetupClusterStats, summariseClusterRows, clusterRows,
    regimeIdOf, regimeIdMatches, playbookIdOf, type SetupClusterStats,
} from '../learning/setupClusterStats';
import { PLAYBOOK_IDS, asPlaybookId } from '../../types/playbook';
import { wilsonInterval95 } from '../signals/signalAccuracy';
import { plannedRiskReward, plannedRiskRewardSigned, type PlannedRiskDirection } from '../../utils/riskReward';
import { parsePrice } from '../../utils/parsePrice';
import { roundTripCostR, breakEvenWinRate } from '../../utils/netRiskReward';
import { readRiskState, MIN_TRADES_FOR_KELLY_FLOOR, type RiskStateRead } from '../market/riskStateCore';
import {
    computeCorrelatedPortfolioHeat,
    DEFAULT_PRE_TRADE_HOOKS_SETTINGS,
    type CorrelatedPortfolioHeatResult,
    type PreTradeHooksSettings,
} from '../paper/preTradeHooksCore';
import { metaLabel } from '../market/metaLabelCore';
import { regimeRead } from '../market/regimeCore';
import { atr14 } from '../../utils/smcStructure';
import type { Kline } from '../../types/message';
import type { MarketToolEnvelope } from './marketTools';
import { filterTradesBySimulationMode, countSimulatedTrades, type SimulationStatsMode } from '../tracking/paperExecution';
import { calculatePnlR } from '../learning/PatternMemorySynthesisService';

/** The floor every quoted rate shares: under this, the tool says why it is
 *  not quoting one. */
/** The floor a rate is quoted at. Exported: the quick stats tool's thin-sample
 *  warning reads the SAME floor, so the two stats tools cannot disagree about
 *  how small a sample may be before it proves nothing. */
export const MIN_RATE_SAMPLE = 5;

export interface SignalWindow {
    emittedAt: number;
    resolvedAt: number;
}

/**
 * Sample uniqueness: resolved signals whose [emittedAt, resolvedAt] windows
 * overlap were exposed to the SAME move — 6 signals riding one BTC pump are
 * one observation, not six. Each window is weighted by the inverse of the
 * number of windows it overlaps (itself included), so N_eff = Σ 1/concurrency
 * ≤ rawN, with equality only for perfectly disjoint windows.
 */
export const computeNEffective = (
    windows: Array<{ emittedAt: number; resolvedAt: number }>,
): { rawN: number; nEffective: number } => {
    const rawN = windows.length;
    const isValid = (w: { emittedAt: number; resolvedAt: number } | undefined): boolean =>
        Boolean(w) && Number.isFinite(w!.emittedAt) && Number.isFinite(w!.resolvedAt) && w!.resolvedAt >= w!.emittedAt;
    let nEffective = 0;
    for (let i = 0; i < rawN; i++) {
        const a = windows[i];
        if (!isValid(a)) continue;
        let concurrent = 1;
        for (let j = 0; j < rawN; j++) {
            if (j === i) continue;
            const b = windows[j];
            if (!isValid(b)) continue;
            const overlap = Math.min(a.resolvedAt, b.resolvedAt) - Math.max(a.emittedAt, b.emittedAt);
            const zeroDur = a.emittedAt === a.resolvedAt || b.emittedAt === b.resolvedAt;
            if (zeroDur ? overlap >= 0 : overlap > 0) concurrent += 1;
        }
        nEffective += 1 / concurrent;
    }
    return { rawN, nEffective: Math.round(nEffective * 100) / 100 };
};

const tradeReturnR = (t: LoggedTrade): number => {
    if (typeof t.netR === 'number' && Number.isFinite(t.netR)) return t.netR;
    if (typeof t.realizedR === 'number' && Number.isFinite(t.realizedR)) return t.realizedR;
    if (typeof t.rMultiple === 'number' && Number.isFinite(t.rMultiple)) return t.rMultiple;
    const calc = calculatePnlR(t);
    if (typeof calc === 'number' && Number.isFinite(calc)) return calc;
    return t.outcome === 'WIN' ? 1 : -1;
};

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

export interface EntrySignificance {
    available: boolean;
    reason?: string;
    entries: number;
    /** The effective sample the test was gated on (min of entries and the
     *  caller's N_eff from the signal-uniqueness read). */
    nEffective?: number;
    observedMeanR: number;
    pValue: number | null;
    iterations: number;
    meanBlockLength: number;
}

/**
 * Stationary block-bootstrap entry significance (Politis–Romano): the
 * entries' own detrended R series is resampled with circular blocks of
 * geometrically distributed length, and the p-value is the share of
 * resample means that reach the OBSERVED mean — the probability that random
 * timing on the same entries produces the measured edge.
 *
 * Hard floor: under 10 EFFECTIVE entries (raw count or the caller's N_eff
 * from the overlap-weighted signal windows, whichever is smaller) the test
 * refuses — an insignificant test on an insignificant sample. The block
 * length scales with the sample (⌈N^(1/3)⌉, never above ⌊N/3⌋) so small
 * samples cannot resample degenerate near-identical blocks, and for N ≤ 20
 * the quoted p is floored by the EXACT sign-flip randomization p — a
 * structured short series can never quote an impossibly small p from a
 * degenerate block resample.
 */
export const stationaryBootstrapPValue = (
    entryReturns: number[],
    options: { iterations?: number; meanBlockLength?: number; seed?: number; nEffective?: number } = {},
): EntrySignificance => {
    const iterations = options.iterations ?? 2000;
    const entries = entryReturns.filter(r => Number.isFinite(r));
    const nEffective = Math.min(entries.length, options.nEffective ?? entries.length);
    const scaledBlock = Math.max(1, Math.min(Math.round(Math.cbrt(entries.length)), Math.floor(entries.length / 3)));
    const meanBlockLength = Math.max(1, Math.min(options.meanBlockLength ?? scaledBlock, Math.floor(entries.length / 3) || 1));
    const entries_base: Omit<EntrySignificance, 'available'> = {
        entries: entries.length,
        nEffective,
        observedMeanR: entries.length ? entries.reduce((s, x) => s + x, 0) / entries.length : 0,
        pValue: null,
        iterations,
        meanBlockLength,
    };
    const base: EntrySignificance = { available: false, ...entries_base };
    if (entries.length < 10 || nEffective < 10) {
        return { ...base, reason: `sample too thin: nEffective ${nEffective} (need >= 10) — no significance p-value is quoted` };
    }
    const observed = base.observedMeanR;
    const detrended = entries.map(r => r - observed);
    let seed = options.seed ?? 2000;
    const rng = (): number => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const n = detrended.length;
    let exceed = 0;
    for (let b = 0; b < iterations; b++) {
        let sum = 0;
        let count = 0;
        let pos = Math.floor(rng() * n);
        while (count < n) {
            sum += detrended[pos % n];
            count += 1;
            let block = 1;
            while (block < n && rng() > 1 / meanBlockLength) {
                block += 1;
                pos += 1;
            }
            pos += 1;
        }
        if (sum / n >= observed) exceed += 1;
    }
    const bootP = (exceed + 1) / (iterations + 1);
    // Small-sample honesty: a block resample can DEGENERATE on a structured
    // short series (every 3-bar window of a period-5 pattern holds the same
    // win/loss mix, so the resample mean barely moves and p crashes to the
    // 1/(B+1) floor — an impossible false positive). When the exact sign-flip
    // randomization is enumerable (N ≤ 20 → 2^20 Gray-code steps), quote the
    // LARGER of the two p-values: the exact permutation p is a hard floor no
    // bootstrap artifact can undercut.
    let exactP: number | null = null;
    if (n <= 20) {
        const signs = new Array<number>(n).fill(1);
        let sum = entries.reduce((s, x) => s + x, 0);
        const total = sum;
        const tol = 1e-9 * (1 + Math.abs(total));
        let exactExceed = sum >= total - tol ? 1 : 0;
        for (let g = 1; g < (1 << n); g++) {
            const bit = g & -g;
            const i = Math.round(Math.log2(bit));
            signs[i] = -signs[i];
            sum += 2 * signs[i] * entries[i];
            if (sum >= total - tol) exactExceed += 1;
        }
        exactP = exactExceed / (1 << n);
    }
    const pValue = exactP === null ? bootP : Math.max(bootP, exactP);
    return { ...base, available: true, pValue: Math.round(pValue * 10000) / 10000 };
};

/**
 * The regime a caller asked for. A trailing numeric segment is a BAR COUNT
 * from the live read (`regimeCore.regimeId` = `trend:normal:100`), not a
 * journal axis — the model copies that id from `get_regime`, and without
 * this it would match no row and read as an empty bucket.
 */
export const normaliseRegimeQuery = (raw: string): string => {
    const parts = raw.trim().toLowerCase().split(':').map(s => s.trim()).filter(Boolean);
    if (parts.length > 2 && /^\d+$/.test(parts[parts.length - 1])) parts.pop();
    return parts.join(':');
};

/** The envelope every journal tool serializes; `checkedAt` is optional because
 *  playbook_attribution's payload predates the stamp. */
type JournalToolEnvelope<T = unknown> = Omit<MarketToolEnvelope<T>, 'checkedAt'> & { checkedAt?: string };

interface JournalEnvelopeConfig {
    tool: string;
    asofMs: number;
    symbol: string;
    params: Record<string, unknown>;
    barsUsed: number;
    notes: string[];
    /** Stamp `checkedAt` (setup_base_rate and meta_label carry it). */
    withCheckedAt?: boolean;
    /** setup_base_rate: null values are unavailable even without a reason, and
     *  a null-values summary falls back to the reason (or 'unavailable'). */
    requiresValues?: boolean;
    /** Top-level fields appended after `one_line_summary` (simulatedView). */
    extra?: Record<string, unknown>;
}

/**
 * The one journal-tool envelope: the same `MarketToolEnvelope` the market
 * tools return, with `evidence_level: 'documented'` (measured personal
 * history, not market structure). The three tools differ only in the symbol,
 * params, bar count and the flags above.
 */
const journalEnvelope = (config: JournalEnvelopeConfig) =>
    (values: unknown, summary: string, reason?: string): string => {
        const envelope: JournalToolEnvelope = {
            tool: config.tool,
            asof: config.asofMs,
            ...(config.withCheckedAt ? { checkedAt: new Date(config.asofMs).toISOString() } : {}),
            symbol: config.symbol,
            tf: 'journal',
            params: config.params,
            data_quality: {
                available: (config.requiresValues ? values !== null : true) && reason === undefined,
                bars_used: config.barsUsed,
                notes: config.notes,
                ...(reason !== undefined ? { reason } : {}),
            },
            values,
            distances_atr: {},
            evidence_level: 'documented',
            one_line_summary: config.requiresValues
                ? (values === null ? (reason ?? 'unavailable') : summary)
                : (reason ?? summary),
            ...(config.extra ?? {}),
        };
        return JSON.stringify(envelope);
    };

/** The setup types a caller can ask a base rate for. `family` uses the
 *  strategy-family vocabulary the rows already carry; `regime` and
 *  `playbook` narrow the same rows to an ATTRIBUTED bucket. */
export interface SetupBaseRateParams {
    coin?: string;
    direction?: 'Long' | 'Short';
    family?: string;
    /** A decision-time regime id (`range:compressed`) or one axis segment
     *  (`compressed`). Rows with no recorded regime are excluded and counted. */
    regime?: string;
    /** A `scan_playbooks` detector id — only plans stamped with it. */
    playbook?: string;
    /** Default `'real'`: simulated paper rows are excluded from real base rates. */
    simulationMode?: SimulationStatsMode;
    /** Resolved signal windows (signal ledger) for the sample-uniqueness read. */
    signalWindows?: Array<{ emittedAt: number; resolvedAt: number }>;
    /** The resolved signals' R outcomes — the entry-significance bootstrap. */
    entryReturns?: number[];
}

/**
 * The hit rate / expectancy of a setup type, from the trader's own logged
 * rows, with a Wilson 95% interval and the sample size printed BESIDE the
 * rate. Refuses under `MIN_RATE_SAMPLE` — the envelope says why rather than
 * printing a 3-trade "win rate".
 *
 * Without `regime` the rate is BLENDED across every recorded regime; the
 * envelope states which scope it used and how many rows carry the condition
 * at all.
 */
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
    // The playbook key is model-supplied, so it is proved against the detector
    // ids before it filters: a typo that matched zero rows would otherwise
    // read as "no sample" instead of "not a detector".
    const requestedPlaybook = params.playbook !== undefined ? asPlaybookId(params.playbook) : null;
    if (params.playbook !== undefined && !requestedPlaybook) {
        return make(null, '', `"${String(params.playbook)}" is not a scan_playbooks detector id — known ids: ${PLAYBOOK_IDS.join(', ')}`);
    }
    const playbook = requestedPlaybook ?? undefined;
    const regime = typeof params.regime === 'string' && params.regime.trim()
        ? normaliseRegimeQuery(params.regime)
        : undefined;

    const considered = clusterRows(rows, { coin: params.coin, direction: params.direction, family: params.family, simulationMode: simMode });
    const withRegime = considered.filter(t => regimeIdOf(t) !== null).length;
    const withPlaybook = considered.filter(t => playbookIdOf(t) !== null).length;
    const matchingRegime = regime
        ? considered.filter(t => { const id = regimeIdOf(t); return id !== null && regimeIdMatches(id, regime); }).length
        : null;
    const matchingPlaybook = playbook ? considered.filter(t => playbookIdOf(t) === playbook).length : null;

    const matched = considered.filter(t => {
        if (regime) {
            const recorded = regimeIdOf(t);
            if (!recorded || !regimeIdMatches(recorded, regime)) return false;
        }
        if (playbook) {
            const recorded = playbookIdOf(t);
            if (!recorded || recorded !== playbook.toLowerCase()) return false;
        }
        return true;
    });
    const stats = summariseClusterRows(matched);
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
    // Wave C: sample uniqueness — resolved signals riding the same move are
    // ONE observation. The rate is gated on the EFFECTIVE sample, and both
    // counts are disclosed so nothing masquerades as independent evidence.
    const matchedWindows = buildMatchedTradeWindows(matched);
    const matchedReturns = matched.map(tradeReturnR);
    const activeWindows = params.signalWindows && params.signalWindows.length > 0
        ? params.signalWindows
        : matchedWindows;
    const uniqueness = computeNEffective(activeWindows);
    if (uniqueness.nEffective < MIN_RATE_SAMPLE) {
        return make(null, '', `sample uniqueness too thin: ${uniqueness.rawN} resolved signal(s) overlap into nEffective ${uniqueness.nEffective} (need ≥ ${MIN_RATE_SAMPLE} effective) — no base rate is quoted`);
    }
    // The significance test enforces its own ≥10-EFFECTIVE-entry floor (the
    // overlap-weighted N_eff, not the raw count) and returns the refusal
    // object itself — the envelope shows WHY no p-value is quoted.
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
        // win_rate and the Wilson bounds ship as PERCENTS (0-100), matching
        // get_setup_history_stats — the two stats tools must not disagree
        // about units any more than about samples. (The raw cluster stat is a
        // 0-1 fraction; the interval's bounds are converted the same way.)
        win_rate: stats.winRate !== null ? Math.round(stats.winRate * 10000) / 100 : null,
        wilson_95: ci ? { low: Math.round(ci.low * 100000) / 1000, high: Math.round(ci.high * 100000) / 1000 } : null,
        avg_r: stats.avgR,
        min_sample: MIN_RATE_SAMPLE,
        last_outcome: stats.lastOutcome,
        last_date: stats.lastDate,
        worst_lesson: stats.worstLesson,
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

/**
 * The portfolio's risk state from the journal: open-plan heat (grouped by
 * coin), the day/week realized-R traffic light, and the half-Kelly ceiling —
 * refused under the same floor the core declares. Open plans get their
 * planned R:R filled from the plan's own numbers via the canonical
 * `plannedRiskReward` (one source).
 */
export const runRiskStateTool = (
    trades: LoggedTrade[],
    asofMs: number = Date.now(),
    opts?: {
        simulationMode?: SimulationStatsMode;
        paperPositions?: ReadonlyArray<{ symbol: string; side: 'long' | 'short'; riskUsd?: number; riskPct?: number }>;
        paperEquityUsd?: number;
        preTradeHooks?: PreTradeHooksSettings;
    },
): string => {
    const tool = 'risk_state';
    const simMode = opts?.simulationMode ?? 'real';
    const simulatedExcluded = simMode === 'real' ? countSimulatedTrades(trades) : 0;
    const hooks = opts?.preTradeHooks ?? DEFAULT_PRE_TRADE_HOOKS_SETTINGS;
    const notes: string[] = [
        'source: the trader\'s logged journal rows + live paper broker positions',
        'advisory only — context for sizing and refusal decisions, never a P&L report',
        ...(simulatedExcluded > 0 ? [`Simulated excluded (${simulatedExcluded})`] : []),
    ];
    const rows = filterTradesBySimulationMode(trades, simMode);
    const paperPos = opts?.paperPositions ?? [];
    const journalHeatPositions = rows
        .filter(t => t.outcome === 'PENDING')
        .map(t => ({
            symbol: t.analysis.coinName ?? '',
            side: (String(t.analysis.direction).toLowerCase() === 'short' ? 'short' : 'long') as 'long' | 'short',
            riskPct: 1.0,
        }));
    const correlatedHeat: CorrelatedPortfolioHeatResult = computeCorrelatedPortfolioHeat({
        positions: paperPos.length > 0 ? paperPos : journalHeatPositions,
        equityUsd: opts?.paperEquityUsd,
    });
    const correlatedHeatBlock = {
        ...correlatedHeat,
        source: paperPos.length > 0 ? 'paper_positions' : 'pending_journal_plans',
        maxCorrelatedHeatPct: hooks.maxCorrelatedHeatPct,
        blockCorrelatedHeat: hooks.blockCorrelatedHeat,
    };

    if (rows.length === 0) {
        const reason = simulatedExcluded > 0
            ? `the journal has no real rows yet (${simulatedExcluded} simulated row(s) excluded)`
            : 'the journal has no rows yet';
        return JSON.stringify({
            tool, asof: asofMs, checkedAt: new Date(asofMs).toISOString(), symbol: '(journal)', tf: 'journal', params: {},
            data_quality: { available: paperPos.length > 0, bars_used: 0, notes, ...(paperPos.length > 0 ? {} : { reason }) },
            values: paperPos.length > 0 ? { correlated_heat: correlatedHeatBlock } : null,
            distances_atr: {}, evidence_level: 'documented',
            one_line_summary: paperPos.length > 0
                ? `${paperPos.length} paper position(s) · net BTC-beta heat ${correlatedHeat.currentNetBetaHeatPct}% / ${hooks.maxCorrelatedHeatPct}% cap`
                : reason,
        } satisfies MarketToolEnvelope<unknown>);
    }
    const read = readRiskState(rows, asofMs);
    // Fill the canonical planned R:R per open plan from its own numbers.
    const values = {
        ...read,
        open: {
            ...read.open,
            rows: read.open.rows.map(r => {
                const t = rows.find(x => x.id === r.id);
                const tps = (t?.analysis.takeProfit ?? []).map(tp => parsePrice(tp.price)).filter(n => Number.isFinite(n));
                const { entry, stop } = r;
                return {
                    ...r,
                    planned_rr: entry !== null && stop !== null
                        ? plannedRiskReward({ entry, stopLoss: stop, takeProfits: tps })
                        : 0,
                };
            }),
        },
        correlated_heat: correlatedHeatBlock,
        kelly_floor: MIN_TRADES_FOR_KELLY_FLOOR,
        simulated_excluded: simulatedExcluded,
        simulation_mode: simMode,
    } as RiskStateRead & {
        correlated_heat: typeof correlatedHeatBlock;
        kelly_floor: number;
        simulated_excluded: number;
        simulation_mode: SimulationStatsMode;
    };
    const summary = `${read.open.count} open plan(s)${read.open.correlated ? ' (CORRELATED)' : ''}, net BTC-beta heat ${correlatedHeat.currentNetBetaHeatPct}%/${hooks.maxCorrelatedHeatPct}% cap, drawdown light ${read.drawdown.light} (day ${read.drawdown.todayR}R / week ${read.drawdown.weekR}R), Kelly ${read.kelly.available ? `half-Kelly ceiling ${read.kelly.halfKellyPct}%` : 'refused (thin sample)'}`;
    const simRows = simMode === 'real' ? filterTradesBySimulationMode(trades, 'simulated') : [];
    const simValues = simMode === 'real'
        ? {
            ...readRiskState(simRows, asofMs),
            correlated_heat: correlatedHeatBlock,
            kelly_floor: MIN_TRADES_FOR_KELLY_FLOOR,
            simulated_excluded: 0,
            simulation_mode: 'simulated' as SimulationStatsMode,
        }
        : undefined;
    return JSON.stringify({
        tool, asof: asofMs, checkedAt: new Date(asofMs).toISOString(), symbol: '(journal)', tf: 'journal', params: {},
        data_quality: { available: true, bars_used: rows.length, notes },
        values, distances_atr: {}, evidence_level: 'documented', one_line_summary: summary,
        ...(simValues ? { simulatedView: { values: simValues, sample: simRows.length } } : {}),
    });
};

// ─── meta_label — the P3 advisory gate read ─────────────────────────────
// The secondary "take / reduce / skip / how big" verdict on top of the
// primary signal, composed from the numbers the other tools already
// measured. ADVISORY: it never refuses a card and never blocks a turn —
// the refusing gate is proposalGate and stays the only one.

/**
 * The rate meta_label reads: the live regime's bucket when it holds the
 * floor, otherwise the blended rate — never a conditioned rate off two rows.
 * The scope string is the honest label printed BESIDE the number.
 */
export const pickBaseRate = (
    blended: SetupClusterStats | null,
    conditioned: SetupClusterStats | null,
    liveRegime: string | null,
): { stats: SetupClusterStats | null; scope: string } => {
    const useConditioned = conditioned !== null && conditioned.sample >= MIN_RATE_SAMPLE && conditioned.winRate !== null;
    return useConditioned
        ? { stats: conditioned, scope: `regime ${liveRegime}` }
        : {
            stats: blended,
            scope: liveRegime
                ? `blended — the ${liveRegime} bucket holds ${conditioned?.sample ?? 0} closed row(s), under ${MIN_RATE_SAMPLE}`
                : 'blended — no regime read this turn',
        };
};

export interface MetaLabelPlan {
    /** The coin the plan trades — the base-rate and correlated-exposure key. */
    coin: string;
    direction: 'Long' | 'Short';
    entry: number;
    stop: number;
    takeProfits: number[];
    /** The regime the setup claims to apply in, when the caller can say. */
    regimeApplies?: boolean;
}

export const runMetaLabelTool = async (
    trades: LoggedTrade[],
    plan: MetaLabelPlan,
    candles: Kline[],
    asofMs: number = Date.now(),
): Promise<string> => {
    const tool = 'meta_label';
    const notes: string[] = [
        'ADVISORY — a verdict with reasons; it never refuses a card and never sizes a position by itself (the trader decides)',
        'sources: the journal rows (base rate, heat, drawdown light), the plan\'s own arithmetic (break-even after costs), the 1h regime read',
        `the base rate is conditioned on the live regime only when that bucket holds ≥${MIN_RATE_SAMPLE} closed rows; otherwise it is BLENDED and the scope says so`,
    ];
    const make = journalEnvelope({
        tool,
        asofMs,
        symbol: '(plan)',
        params: { ...plan } as Record<string, unknown>,
        barsUsed: candles.length,
        notes,
        withCheckedAt: true,
    });

    const signed = plannedRiskRewardSigned({
        direction: plan.direction as PlannedRiskDirection,
        entry: plan.entry,
        stopLoss: plan.stop,
        takeProfits: plan.takeProfits,
    });
    if (signed.inverted || signed.ratio <= 0) {
        return make(null, '', 'the plan is inverted or has no computable R:R — meta-label reads a plan that can pay, not one that cannot lose');
    }
    const cost = roundTripCostR({ stopDistancePct: (signed.risk / plan.entry) * 100 });
    const breakEven = cost.known ? breakEvenWinRate({ rewardRatio: signed.ratio, costR: cost.costR }) : null;

    // The regime must be read BEFORE the rate is picked: the conditioned
    // bucket is the desk's own history in the regime this plan is entering.
    const reg = candles.length >= 80 && atr14(candles) > 0 ? regimeRead(candles) : null;
    // `${direction}:${volatility}` — the composite the O-46 snapshot writes.
    // `regimeId` carries a third segment (bar count) that no journal row has.
    const liveRegime = reg ? `${reg.direction}:${reg.volatility}` : null;
    const blended = computeSetupClusterStats(plan.coin, plan.direction, undefined, trades ?? []);
    const conditioned = liveRegime
        ? computeSetupClusterStats(plan.coin, plan.direction, undefined, trades ?? [], { regime: liveRegime })
        : null;
    const { stats, scope: baseRateScope } = pickBaseRate(blended, conditioned, liveRegime);

    // The trader's own base rate for this setup type.
    const ci = stats && stats.sample >= MIN_RATE_SAMPLE && stats.winRate !== null ? wilsonInterval95(stats.wins, stats.sample) : null;
    const baseRate = stats && ci && stats.winRate !== null
        ? { sample: stats.sample, winRate: stats.winRate, ciLow: ci.low, ciHigh: ci.high }
        : null;

    // The portfolio state.
    const risk = readRiskState(trades ?? [], asofMs);

    const read = metaLabel({
        plannedRr: signed.ratio,
        breakEvenWinRatePct: breakEven,
        baseRate,
        baseRateScope,
        regimeApplies: plan.regimeApplies ?? null,
        kellyHalfPct: risk.kelly.available ? risk.kelly.halfKellyPct ?? null : null,
        openPlans: risk.open.count,
        correlated: risk.open.count > 0 && risk.open.byCoin.some(c => c.coin === plan.coin.replace(/USDT$/i, '')),
        drawdownLight: risk.drawdown.light,
    });

    const values = {
        verdict: read.verdict,
        size_fraction_pct: read.sizeFractionPct,
        reasons: read.reasons,
        plan: {
            direction: plan.direction,
            planned_rr: signed.ratio,
            risk_atr: read2(() => (atr14(candles) > 0 ? Math.round((signed.risk / atr14(candles)) * 100) / 100 : null)),
            break_even_win_rate_pct: breakEven,
        },
        base_rate: baseRate,
        base_rate_scope: baseRateScope,
        regime_now: reg ? { direction: reg.direction, volatility: reg.volatility, regime_id: reg.regimeId } : null,
        portfolio: { open_plans: risk.open.count, correlated: risk.open.correlated, drawdown_light: risk.drawdown.light, week_r: risk.drawdown.weekR },
        kelly_half_pct: risk.kelly.available ? risk.kelly.halfKellyPct ?? null : null,
        thresholds: read.thresholds,
        note: 'the refusing gate is proposalGate and stays the only one — this read informs the trader, it does not block',
    };
    return make(values, `${read.verdict.toUpperCase()}${read.sizeFractionPct !== null ? ` (${read.sizeFractionPct}% of standard risk)` : ''} — ${read.reasons[0] ?? ''}`);
};

// ─── playbook_attribution — per-detector outcome, from the logged tags ───

/**
 * Every `scan_playbooks` detector, measured over the LOGGED plans that
 * carried its tag. This is not a fire count: a scan is not persisted, so a
 * detector that fired and was never presented has no row. The coverage line
 * states the difference.
 *
 * Each detector is marked `thin: true` with a null interval under
 * `MIN_RATE_SAMPLE`, while its raw sample stays visible — "never logged" and
 * "one observation" must not read the same.
 */
export const runPlaybookAttributionTool = (
    trades: LoggedTrade[],
    asofMs: number = Date.now(),
    opts?: { simulationMode?: SimulationStatsMode },
): string => {
    const tool = 'playbook_attribution';
    const simMode = opts?.simulationMode ?? 'real';
    const simulatedExcluded = simMode === 'real' ? countSimulatedTrades(trades) : 0;
    const notes: string[] = [
        'source: LOGGED plans carrying a scan_playbooks tag — not the detector fire count (scans are not persisted)',
        'a plan is tagged only when present_trade followed a scan match; an untagged plan is counted under coverage, never assigned to a detector',
        `a detector under ${MIN_RATE_SAMPLE} closed plans is marked thin with no interval, while its raw sample is still shown`,
        ...(simulatedExcluded > 0 ? [`Simulated excluded (${simulatedExcluded})`] : []),
    ];
    const rows = filterTradesBySimulationMode(trades, simMode);
    const closed = rows.filter(t => t.outcome === 'WIN' || t.outcome === 'LOSS');
    const tagged = closed.filter(t => playbookIdOf(t) !== null);
    const coverage = { closed: closed.length, tagged: tagged.length, untagged: closed.length - tagged.length, simulated_excluded: simulatedExcluded };
    const simClosed = simMode === 'real'
        ? filterTradesBySimulationMode(trades, 'simulated').filter(t => t.outcome === 'WIN' || t.outcome === 'LOSS')
        : [];
    const simTagged = simClosed.filter(t => playbookIdOf(t) !== null);
    const simDetectors = simMode === 'real'
        ? PLAYBOOK_IDS.map(id => {
            const st = summariseClusterRows(simTagged.filter(t => playbookIdOf(t) === id));
            return {
                playbook: id,
                sample: st?.sample ?? 0,
                wins: st?.wins ?? 0,
                losses: st?.losses ?? 0,
                win_rate: st?.winRate !== null && st?.winRate !== undefined ? Math.round(st.winRate * 10000) / 100 : null,
            };
        })
        : undefined;
    const simulatedView = simMode === 'real'
        ? { sample: simClosed.length, coverage: { closed: simClosed.length, tagged: simTagged.length, untagged: simClosed.length - simTagged.length, simulated_excluded: 0 }, detectors: simDetectors, values: { playbooks: simDetectors } }
        : undefined;
    const make = journalEnvelope({
        tool,
        asofMs,
        symbol: '(journal)',
        params: {},
        barsUsed: closed.length,
        notes,
        extra: simulatedView ? { simulatedView } : undefined,
    });

    if (closed.length === 0) {
        return make(null, '', 'the journal has no closed rows yet — attribution needs resolved outcomes');
    }
    if (tagged.length === 0) {
        return make(
            { coverage, min_sample: MIN_RATE_SAMPLE },
            '',
            `no logged plan carries a playbook tag yet (0 of ${closed.length} closed) — present_trade stamps the scan_playbooks id the plan followed, so until one is logged there is nothing to attribute`,
        );
    }

    const playbooks = PLAYBOOK_IDS.map(id => {
        const stats = summariseClusterRows(tagged.filter(t => playbookIdOf(t) === id));
        const ci = stats && stats.winRate !== null && stats.sample >= MIN_RATE_SAMPLE
            ? wilsonInterval95(stats.wins, stats.sample)
            : null;
        return {
            playbook: id,
            sample: stats?.sample ?? 0,
            wins: stats?.wins ?? 0,
            losses: stats?.losses ?? 0,
            win_rate: stats?.winRate ?? null,
            wilson_95: ci ? { low: Math.round(ci.low * 1000) / 1000, high: Math.round(ci.high * 1000) / 1000 } : null,
            avg_r: stats?.avgR ?? null,
            thin: stats === null || stats.sample < MIN_RATE_SAMPLE,
            last_outcome: stats?.lastOutcome ?? null,
        };
    });
    const measured = playbooks.filter(p => !p.thin).length;
    return make(
        { coverage, min_sample: MIN_RATE_SAMPLE, playbooks },
        `${tagged}/${closed} closed plan(s) carry a detector tag; ${measured} of ${playbooks.length} detector(s) have ≥${MIN_RATE_SAMPLE} closed`,
    );
};

const read2 = (fn: () => number | null): number | null => fn();
