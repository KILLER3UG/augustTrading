/** `risk_state`: how much is at risk now, how the week went, and a ceiling on position size. */
import type { LoggedTrade } from '../../../types/trade';
import { plannedRiskReward } from '../../../utils/riskReward';
import { parsePrice } from '../../../utils/parsePrice';
import { readRiskState, MIN_TRADES_FOR_KELLY_FLOOR, type RiskStateRead } from '../../market/riskStateCore';
import {
    computeCorrelatedPortfolioHeat,
    DEFAULT_PRE_TRADE_HOOKS_SETTINGS,
    type CorrelatedPortfolioHeatResult,
    type PreTradeHooksSettings,
} from '../../paper/preTradeHooksCore';
import type { MarketToolEnvelope } from '../marketTools';
import { filterTradesBySimulationMode, countSimulatedTrades, type SimulationStatsMode } from '../../tracking/paperExecution';

/** Open plans count as risk per coin. With paper positions open, those are used for the shared Bitcoin risk instead. */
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
