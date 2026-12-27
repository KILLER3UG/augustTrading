import type { LoggedTrade } from '../../../../types';
import { baseOf } from '../../../../utils/symbol';
import { setupRecord } from '../../../learning/pastTrades/setupRecord';
import { wilsonInterval95 } from '../../../signals/signalAccuracy';
import { readSignals } from '../../../signals/signalLedger';
import { countSimulatedTrades, filterTradesBySimulationMode, type SimulationStatsMode } from '../../../tracking/paperExecution';
import { MIN_RATE_SAMPLE } from '../../journalTools';
import { fetchFuturesOHLCV } from '../../MarketDataService';
import { calculateIndicators } from '../../TechnicalAnalysisService';
import { asString, asSymbol, importMarketTools } from '../internal';
import { rejectedResult } from '../toolResults';
import type { DeskToolHandlers } from '../types';

/** What a setup is likely to do, from simulated price paths, and what the trader's past trades like it did. */

const numeric = (value: unknown): number =>
    typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : NaN;
const isPrice = (v: number): boolean => Number.isFinite(v) && v > 0;
const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, Math.round(v)));
const roundTo = (v: number, decimals: number): number => Math.round(v * 10 ** decimals) / 10 ** decimals;

interface SimulatedSetup {
    direction: 'Long' | 'Short';
    entry: number;
    stopLoss: number;
    takeProfits: number[];
}

/** The setup from the arguments, or the reason why it makes no sense. */
const readSetup = (args: Record<string, unknown>): SimulatedSetup | string => {
    const word = asString(args.direction).toLowerCase();
    const long = word === 'long' || word === 'buy';
    if (!long && word !== 'short' && word !== 'sell') return 'direction must be "long" (buy) or "short" (sell).';
    const entry = numeric(args.entry);
    const stopLoss = numeric(args.stop_loss);
    if (!isPrice(entry) || !isPrice(stopLoss)) return 'entry and stop_loss must be positive prices.';
    if (long ? stopLoss >= entry : stopLoss <= entry) {
        return `for a ${long ? 'long' : 'short'}, stop_loss must be ${long ? 'below' : 'above'} entry.`;
    }
    const targets = Array.isArray(args.take_profits) ? args.take_profits.map(numeric) : [];
    const valid = targets.every(t => isPrice(t) && (long ? t > entry : t < entry));
    if (targets.length < 1 || targets.length > 3 || !valid) {
        return `take_profits needs 1–3 positive, finite prices ${long ? 'above' : 'below'} entry.`;
    }
    return {
        direction: long ? 'Long' : 'Short',
        entry,
        stopLoss,
        takeProfits: [...new Set(targets)].sort((a, b) => (long ? a - b : b - a)),
    };
};

/** How many R each real trade and each finished signal made. Signals that are also in the journal count once. */
const pastResultsInR = (trades: LoggedTrade[]): number[] => {
    const fromJournal = filterTradesBySimulationMode(trades, 'real')
        .filter(t => t.source !== 'signal' && (t.outcome === 'WIN' || t.outcome === 'LOSS'))
        .map(t => t.netR ?? t.realizedR ?? t.rMultiple)
        .filter((r): r is number => typeof r === 'number' && Number.isFinite(r));
    const fromSignals = readSignals()
        .filter(row => row.resolution && row.resolution.status !== 'never_triggered' && Number.isFinite(row.resolution.outcomeR))
        .map(row => row.resolution!.outcomeR);
    return [...fromJournal, ...fromSignals];
};

const SIMULATED_ONLY = new Set(['only', 'simulated', 'true']);

export const simulationTools: DeskToolHandlers = {
    async run_monte_carlo(call, context, fallback) {
        const reject = (reason: string) => rejectedResult(call, `run_monte_carlo rejected: ${reason}`);
        const args = call.arguments;
        const setup = readSetup(args);
        if (typeof setup === 'string') return reject(setup);

        const timeframe = (asString(args.timeframe) || context.chartInterval || '1h').slice(0, 20);
        const symbol = asSymbol(args.symbol, fallback);
        const { closedCandles } = await importMarketTools();
        const candles = await fetchFuturesOHLCV(symbol, timeframe, 220).catch(() => []);
        const closed = candles.length > 0 ? closedCandles(candles, timeframe, Date.now()) : [];

        const usableAtr = (v: number): boolean => isPrice(v) && Number.isFinite(v / setup.entry);
        const givenAtr = numeric(args.atr);
        if (args.atr !== undefined && !usableAtr(givenAtr)) return reject('atr must be a positive finite value in price units.');
        const atrSource = args.atr !== undefined ? 'caller' : 'measured';
        const atr = atrSource === 'caller' ? givenAtr : candles.length >= 30 ? calculateIndicators(candles).atr : NaN;
        if (!usableAtr(atr)) {
            return reject(`no atr supplied and ATR14 could not be measured from the tape for ${symbol} ${timeframe} (${candles.length > 0 ? `${candles.length} candles fetched` : 'fetch failed'}). Retry once; if it still fails, either supply atr explicitly — the receipt will name it as caller-supplied — or skip the simulation.`);
        }

        const count = numeric(args.num_simulations ?? 1000);
        const steps = numeric(args.max_steps ?? 100);
        if (!Number.isFinite(count) || !Number.isFinite(steps)) return reject('num_simulations and max_steps must be finite numbers.');
        const maxSteps = clamp(steps, 10, 1000);

        // The risk of losing the account is only worked out when all three are given.
        const accountArgs = [args.account_balance, args.position_size, args.leverage];
        if (accountArgs.some(value => value !== undefined && !isPrice(numeric(value)))) {
            return reject('account inputs must be positive finite numbers.');
        }
        const [balance, margin, leverage] = accountArgs.map(numeric);
        const withAccount = accountArgs.every(value => value !== undefined);
        if (withAccount && (margin > balance || leverage < 1 || !Number.isFinite(margin * leverage))) {
            return reject('position_size is margin, cannot exceed account_balance, and leverage must be at least 1.');
        }

        const [
            { MIN_CANDLES, simulateFromCandles }, { simulateRandomWalkAsync }, { MIN_PAST_TRADES, ruinRiskFromTrades }, { monteCarloReport },
        ] = await Promise.all([
            import('../../monteCarlo/candleResample'), import('../../monteCarlo/randomWalkAsync'),
            import('../../monteCarlo/ruinRisk'), import('../../monteCarlo/monteCarloReport'),
        ]);
        const pastResults = withAccount ? pastResultsInR(context.trades ?? []) : [];
        if (withAccount && pastResults.length < MIN_PAST_TRADES) {
            return reject(`account ruin needs ≥ ${MIN_PAST_TRADES} settled R outcomes (journal + signal ledger); got ${pastResults.length}. Refusing to fake ruin from a parametric guess.`);
        }

        // Paths made from the coin's own candles are better. With too few candles they are drawn from the ATR.
        const simulation = { ...setup, numSimulations: clamp(count, 100, 5000), maxSteps };
        const result = (closed.length >= MIN_CANDLES ? simulateFromCandles({ ...simulation, candles: closed }) : null)
            ?? await simulateRandomWalkAsync({ ...simulation, atr, timeframe });
        const ruin = withAccount ? ruinRiskFromTrades(pastResults, balance, margin) : null;
        const report = monteCarloReport(result, ruin ?? undefined, { ...setup, symbol, atr, timeframe, maxSteps, atrSource });
        const someAccountArgs = !withAccount && accountArgs.some(value => value !== undefined);
        return {
            content: someAccountArgs
                ? `${report}\n(Ruin risk skipped: pass account_balance, position_size AND leverage together to run it.)`
                : report,
        };
    },

    async get_setup_history_stats(call, context, fallback) {
        const coin = baseOf(asSymbol(call.arguments.symbol, fallback));
        const word = asString(call.arguments.direction).toLowerCase();
        const direction = word === 'long' ? 'Long' : word === 'short' ? 'Short' : undefined;
        const wanted = asString(call.arguments.simulated).toLowerCase();
        const mode: SimulationStatsMode = SIMULATED_ONLY.has(wanted) ? 'simulated' : wanted === 'all' ? 'all' : 'real';
        const trades = context.trades || [];

        const statsFor = (simulationMode: SimulationStatsMode) => {
            const record = setupRecord({ coin, direction }, trades, { simulationMode });
            if (!record) {
                return { coin, direction: direction ?? 'any', sample: 0, note: `No closed trades logged for ${coin}${direction ? ` ${direction}` : ''}.` };
            }
            const { sample, wins, losses, winRate, avgR } = record;
            const interval = winRate !== null && sample > 0 ? wilsonInterval95(wins, sample) : null;
            return {
                coin,
                direction: direction ?? 'any',
                sample,
                wins,
                losses,
                /** In percent, like the interval below. */
                winRate: winRate !== null ? roundTo(winRate * 100, 2) : null,
                wilson95: interval ? { low: roundTo(interval.low * 100, 3), high: roundTo(interval.high * 100, 3) } : null,
                ...(sample < MIN_RATE_SAMPLE && winRate !== null
                    ? { thinSampleNote: `only ${sample} closed rows — below the ${MIN_RATE_SAMPLE} floor setup_base_rate quotes at; treat this rate as indicative, not measured (setup_base_rate refuses to answer at this size)` }
                    : {}),
                avgR: avgR !== null ? roundTo(avgR, 2) : null,
                lastOutcome: record.lastOutcome,
                lastDate: record.lastDate ? record.lastDate.slice(0, 10) : null,
                worstLesson: record.lastLesson,
            };
        };
        const stats = statsFor(mode);
        return {
            content: JSON.stringify({
                ...stats,
                simulationMode: mode,
                simulatedExcluded: mode === 'real' ? countSimulatedTrades(trades) : 0,
                simulatedView: mode === 'simulated' ? stats : statsFor('simulated'),
            }, null, 2),
        };
    },
};
