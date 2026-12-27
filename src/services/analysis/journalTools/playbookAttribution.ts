/** `playbook_attribution`: how the plans of each `scan_playbooks` detector turned out. */
import type { LoggedTrade } from '../../../types/trade';
import { summarizeTrades, playbookOf } from '../../learning/pastTrades/setupRecord';
import { PLAYBOOK_IDS } from '../../../types/playbook';
import { wilsonInterval95 } from '../../signals/signalAccuracy';
import { filterTradesBySimulationMode, countSimulatedTrades, type SimulationStatsMode } from '../../tracking/paperExecution';
import { MIN_RATE_SAMPLE, journalEnvelope } from './envelope';

/** Counts logged plans, not how often a detector fired, since scans are not saved. A detector with few trades is marked
 *  `thin` and keeps its count, so "never" and "once" read differently. */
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
    const tagged = closed.filter(t => playbookOf(t) !== null);
    const coverage = { closed: closed.length, tagged: tagged.length, untagged: closed.length - tagged.length, simulated_excluded: simulatedExcluded };
    const simClosed = simMode === 'real'
        ? filterTradesBySimulationMode(trades, 'simulated').filter(t => t.outcome === 'WIN' || t.outcome === 'LOSS')
        : [];
    const simTagged = simClosed.filter(t => playbookOf(t) !== null);
    const simDetectors = simMode === 'real'
        ? PLAYBOOK_IDS.map(id => {
            const st = summarizeTrades(simTagged.filter(t => playbookOf(t) === id));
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

    // Rates are in percent, like the other journal tools.
    const playbooks = PLAYBOOK_IDS.map(id => {
        const stats = summarizeTrades(tagged.filter(t => playbookOf(t) === id));
        const ci = stats && stats.winRate !== null && stats.sample >= MIN_RATE_SAMPLE
            ? wilsonInterval95(stats.wins, stats.sample)
            : null;
        return {
            playbook: id,
            sample: stats?.sample ?? 0,
            wins: stats?.wins ?? 0,
            losses: stats?.losses ?? 0,
            win_rate: stats?.winRate != null ? Math.round(stats.winRate * 10000) / 100 : null,
            wilson_95: ci ? { low: Math.round(ci.low * 100000) / 1000, high: Math.round(ci.high * 100000) / 1000 } : null,
            avg_r: stats?.avgR ?? null,
            thin: stats === null || stats.sample < MIN_RATE_SAMPLE,
            last_outcome: stats?.lastOutcome ?? null,
        };
    });
    const measured = playbooks.filter(p => !p.thin).length;
    return make(
        { coverage, min_sample: MIN_RATE_SAMPLE, playbooks },
        `${tagged.length}/${closed.length} closed plan(s) carry a detector tag; ${measured} of ${playbooks.length} detector(s) have ≥${MIN_RATE_SAMPLE} closed`,
    );
};
