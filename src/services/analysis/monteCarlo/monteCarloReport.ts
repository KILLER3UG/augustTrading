/** The text that the model reads after a simulation. It names what each number stands for, so that none is misquoted. */

import type { CandleResampleResult } from './candleResample';
import type { TradeSetup } from './pathOutcome';
import type { RuinRiskResult } from './ruinRisk';
import type { MonteCarloResult } from './summarizePaths';

export interface ReportInputs extends TradeSetup {
    symbol?: string;
    atr: number;
    atrSource: 'caller' | 'measured';
    timeframe: string;
    maxSteps: number;
}

const isFromCandles = (result: MonteCarloResult): result is CandleResampleResult => result.mode === 'empirical_bootstrap';

const signed = (value: number, digits: number): string => `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`;

const driftText = ({ tapeDriftPct, barsUsed }: CandleResampleResult): string =>
    `resampled tape drift ${signed(tapeDriftPct, 1)}% over ${barsUsed} bars`;

const setupLine = ({ symbol, direction, entry, stopLoss, takeProfits, atr, timeframe }: ReportInputs): string =>
    `Setup: ${symbol ? `${symbol} ` : ''}${direction} entry ${entry.toLocaleString()} · SL ${stopLoss.toLocaleString()} · TPs ${takeProfits.map(t => t.toLocaleString()).join(' / ')} · ATR ${atr.toLocaleString()} (${timeframe})`;

const assumptionsLine = (result: MonteCarloResult, { atrSource, maxSteps }: ReportInputs): string => {
    const atr = atrSource === 'measured' ? 'measured from the tape (ATR14)' : 'supplied by the caller';
    const paths = isFromCandles(result) ? driftText(result) : 'timeframe is a label only; neutral initial drift/regime';
    return `Assumptions: ${maxSteps} candles maximum; ATR ${atr}, ${paths}. Seed ${result.seedUsed}. Average duration includes timeouts.`;
};

const methodLine = (result: MonteCarloResult): string => isFromCandles(result)
    ? `Empirical bootstrap: paths resample the tape's own closed-bar log returns in 5-bar blocks (fat tails and clustering preserved; ${driftText(result)}) · P(TP before SL) ${result.pHitTpBeforeSl.toFixed(1)}% of resolved paths · expected ${result.expectedBarsToBarrier.toFixed(0)} bars to a barrier · tail MAE p95 ${result.tailMaeP95.toFixed(2)}% · CVaR95 ${result.cvar95R.toFixed(2)}R (mean R of the worst 5%, net of costs) · ${result.barsUsed} closed bars resampled.`
    : `GBM fallback: fewer than 100 closed bars were available, so these paths are parametric normal random walks scaled by ATR (neutral initial drift) — NOT the tape's own return distribution; treat every number here as coarse.`;

const accountLine = (ruin: RuinRiskResult): string => {
    const underwater = ruin.triplePenanceTimeUnderwaterTrades;
    return [
        `Account risk over 100 fixed-fractional trades: P(≥25% drawdown) ${ruin.prob25pctDrawdown.toFixed(1)}%`,
        `P(≥50%) ${ruin.prob50pctDrawdown.toFixed(1)}%`,
        `P(≥75%) ${ruin.prob75pctDrawdown.toFixed(1)}%`,
        `mean equity after 100 trades ${ruin.expectedEquityAfter100.toLocaleString()}`,
        `Kelly-optimal size ${ruin.kellyOptimalSize.toFixed(1)}% of account`,
        `bootstrapped from ${ruin.samples} settled R outcomes`,
        `CVaR95 drawdown ${ruin.cvar95DrawdownPct.toFixed(1)}%`,
        `expected max drawdown ${ruin.expectedMaxDrawdownPct.toFixed(1)}%`,
        `AR(1) ρ ${ruin.ar1Rho1?.toFixed(2) ?? '—'}`,
        `triple-penance max DD ${ruin.triplePenanceMaxDdPct?.toFixed(1) ?? '—'}%${underwater === null ? '' : ` (≈ ${underwater} trades underwater)`}.`,
    ].join(' · ');
};

export const monteCarloReport = (result: MonteCarloResult, ruin: RuinRiskResult | undefined, inputs: ReportInputs): string => {
    const { probabilities: p, confidenceInterval: range } = result;
    return [
        `MONTE CARLO — ${result.simulations} simulated paths on ${result.timeframe}:`,
        setupLine(inputs),
        `Win rate ${result.winRate.toFixed(1)}% (${result.winCount}/${result.simulations}) · EV ${signed(result.expectedValue, 2)}% over resolved paths only (timeouts excluded; unleveraged)`,
        `Terminal outcomes (% of paths): TP1 ${p.tp1Hit.toFixed(1)} · TP2 ${p.tp2Hit.toFixed(1)} · TP3 ${p.tp3Hit.toFixed(1)} · SL ${p.slHit.toFixed(1)} · timeout ${p.timeout.toFixed(1)} (buckets are exclusive — a path counts once)`,
        `Avg win ${result.avgWinPercent.toFixed(2)}% · avg loss ${result.avgLossPercent.toFixed(2)}% · avg adverse excursion ${result.maxDrawdownAvg.toFixed(2)}% · avg resolution ${result.timeToOutcomeAvg.toFixed(0)} candles`,
        `5th–95th percentile trade PnL range: ${range.lower.toFixed(2)}% to ${range.upper.toFixed(2)}% (per-trade PnL, not account equity).`,
        assumptionsLine(result, inputs),
        methodLine(result),
        ...(ruin ? [accountLine(ruin)] : []),
        'Statistical estimate from simulated price paths, NOT a forecast — quote probabilities with the setup assumptions, never as certainty.',
    ].join('\n');
};
