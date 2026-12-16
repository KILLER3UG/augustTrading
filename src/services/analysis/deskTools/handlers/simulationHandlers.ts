import type { DeskToolBody, DeskToolCall, DeskToolContext, DeskToolResult } from '../types';
import { rejectedResult } from '../guards';
import { asString, asSymbol } from '../internal';
import { baseOf } from '../../../../utils/symbol';
import { filterTradesBySimulationMode, countSimulatedTrades, type SimulationStatsMode } from '../../../tracking/paperExecution';
/** The one lazy door to the market-structure tool adapters (O-146: not in the entry graph). */
const importMarketTools = (): Promise<typeof import('../../marketTools')> => import('../../marketTools');
import { computeSetupClusterStats } from '../../../learning/setupClusterStats';
import { wilsonInterval95 } from '../../../signals/signalAccuracy';
import { MIN_RATE_SAMPLE } from '../../journalTools';
import type { RuinRiskResult } from '../../MonteCarloService';

/**
 * simulationHandlers — run_monte_carlo and get_setup_history_stats.
 *
 * Moved out of `executor` › `executeDeskTool`'s switch verbatim. `runSimulationTool` runs
 * its own switch over the same cases: a case that returned a finished
 * `DeskToolResult` still does; a case that set `content` and broke out now
 * returns it as a `DeskToolBody`, and the executor applies the budget, the
 * freshness stamps and the cache to it exactly as before.
 */
export async function runSimulationTool(call: DeskToolCall, context: DeskToolContext, fallback: string): Promise<DeskToolResult | DeskToolBody> {
    let content: string;

    switch (call.name) {
            case 'run_monte_carlo': {
                const dirRaw = (asString(call.arguments.direction) || '').toLowerCase();
                const dirWord = ['long', 'buy'].includes(dirRaw) ? 'Long' : ['short', 'sell'].includes(dirRaw) ? 'Short' : '';
                const numeric = (value: unknown): number =>
                    typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : NaN;
                const entry = numeric(call.arguments.entry);
                const stopLoss = numeric(call.arguments.stop_loss);
                const rawTps = Array.isArray(call.arguments.take_profits) ? call.arguments.take_profits.map(numeric) : [];
                if (!dirWord) {
                    return rejectedResult(call, 'run_monte_carlo rejected: direction must be "long" (buy) or "short" (sell).');
                }
                const priceOk = (v: number): boolean => Number.isFinite(v) && v > 0;
                if (!priceOk(entry) || !priceOk(stopLoss)) {
                    return rejectedResult(call, 'run_monte_carlo rejected: entry and stop_loss must be positive prices.');
                }
                const stopSideOk = dirWord === 'Long' ? stopLoss < entry : stopLoss > entry;
                if (!stopSideOk) {
                    return rejectedResult(call, `run_monte_carlo rejected: for a ${dirWord.toLowerCase()}, stop_loss must be ${dirWord === 'Long' ? 'below' : 'above'} entry.`);
                }
                const winningSide = dirWord === 'Long'
                    ? (t: number) => priceOk(t) && t > entry
                    : (t: number) => priceOk(t) && t < entry;
                if (rawTps.length < 1 || rawTps.length > 3 || !rawTps.every(winningSide)) {
                    return rejectedResult(call, `run_monte_carlo rejected: take_profits needs 1–3 positive, finite prices ${dirWord === 'Long' ? 'above' : 'below'} entry.`);
                }
                const tps = [...new Set(rawTps)].sort((a, b) => (dirWord === 'Long' ? a - b : b - a));
                const ivl = (asString(call.arguments.timeframe) || context.chartInterval || '1h').slice(0, 20);
                const sym = asSymbol(call.arguments.symbol, fallback);
                // Wave C: the tape is fetched ONCE — it feeds the ATR
                // measurement AND the empirical block-bootstrap (≥ 100 closed
                // bars resample the tape's OWN returns; a shorter tape falls
                // back to the labeled GBM path).
                const { fetchFuturesOHLCV } = await import('../../MarketDataService');
                const { closedCandles } = await importMarketTools();
                const { calculateIndicators } = await import('../../TechnicalAnalysisService');
                const tape = await fetchFuturesOHLCV(sym, ivl, 220).catch(() => []);
                const asofNow = Date.now();
                const closed = tape.length > 0 ? closedCandles(tape, ivl, asofNow) : [];
                const measuredAtr = tape.length >= 30
                    ? calculateIndicators(tape).atr
                    : NaN;
                const callerAtr = call.arguments.atr === undefined ? NaN : numeric(call.arguments.atr);
                const callerAtrValid = priceOk(callerAtr) && Number.isFinite(callerAtr / entry);
                if (call.arguments.atr !== undefined && !callerAtrValid) {
                    return rejectedResult(call, 'run_monte_carlo rejected: atr must be a positive finite value in price units.');
                }
                let atr: number;
                let atrSource: 'caller' | 'measured';
                if (callerAtrValid) {
                    atr = callerAtr;
                    atrSource = 'caller';
                } else {
                    if (!priceOk(measuredAtr) || !Number.isFinite(measuredAtr / entry)) {
                        return rejectedResult(call, `run_monte_carlo rejected: no atr supplied and ATR14 could not be measured from the tape for ${sym} ${ivl} (${tape.length > 0 ? `${tape.length} candles fetched` : 'fetch failed'}). Retry once; if it still fails, either supply atr explicitly — the receipt will name it as caller-supplied — or skip the simulation.`);
                    }
                    atr = measuredAtr;
                    atrSource = 'measured';
                }
                const count = numeric(call.arguments.num_simulations ?? 1000);
                const steps = numeric(call.arguments.max_steps ?? 100);
                if (!Number.isFinite(count) || !Number.isFinite(steps)) {
                    return rejectedResult(call, 'run_monte_carlo rejected: num_simulations and max_steps must be finite numbers.');
                }
                const numSimulations = Math.min(5000, Math.max(100, Math.round(count)));
                const maxSteps = Math.min(1000, Math.max(10, Math.round(steps)));
                const accountValues = [call.arguments.account_balance, call.arguments.position_size, call.arguments.leverage];
                if (accountValues.some(value => value !== undefined && !priceOk(numeric(value)))) {
                    return rejectedResult(call, 'run_monte_carlo rejected: account inputs must be positive finite numbers.');
                }
                const [balRaw, sizeRaw, levRaw] = accountValues.map(numeric);
                const ruinArgs = accountValues.every(value => value !== undefined)
                    ? { accountBalance: balRaw, positionSize: sizeRaw, leverage: levRaw }
                    : null;
                if (ruinArgs && (sizeRaw > balRaw || levRaw < 1 || !Number.isFinite(sizeRaw * levRaw))) {
                    return rejectedResult(call, 'run_monte_carlo rejected: position_size is margin, cannot exceed account_balance, and leverage must be at least 1.');
                }
                const { runSimulationAsync, empiricalBootstrapSimulation, calculateRuinRiskFromSeries, monteCarloToMarkdown } = await import('../../MonteCarloService');
                // Wave C: the account ruin sim bootstraps the trader's ACTUAL
                // settled R series (journal + signal ledger, deduped by
                // provenance) — refused under 20 samples rather than faked
                // from a parametric guess.
                let ruinSeries: number[] = [];
                if (ruinArgs) {
                    const journalRs = filterTradesBySimulationMode(context.trades ?? [], 'real')
                        .filter(t => t.source !== 'signal' && (t.outcome === 'WIN' || t.outcome === 'LOSS'))
                        .map(t => t.netR ?? t.realizedR ?? t.rMultiple)
                        .filter((r): r is number => typeof r === 'number' && Number.isFinite(r));
                    const { readSignals } = await import('../../../signals/signalLedger');
                    const signalRows = readSignals();
                    const signalRs = signalRows
                        .filter(row => row.resolution && row.resolution.status !== 'never_triggered' && Number.isFinite(row.resolution.outcomeR))
                        .map(row => ({ emittedAt: row.signal.emittedAt, resolvedAt: row.resolution!.at, r: row.resolution!.outcomeR }));
                    ruinSeries = [...journalRs, ...signalRs.map(s => s.r)];
                    if (ruinSeries.length < 20) {
                        return rejectedResult(call, `run_monte_carlo rejected: account ruin needs ≥ 20 settled R outcomes (journal + signal ledger); got ${ruinSeries.length}. Refusing to fake ruin from a parametric guess.`);
                    }
                }
                let mc;
                if (closed.length >= 100) {
                    mc = empiricalBootstrapSimulation({
                        entry,
                        stopLoss,
                        takeProfits: tps,
                        direction: dirWord,
                        numSimulations,
                        maxSteps,
                        candles: closed,
                    });
                }
                if (!mc) {
                    // Fewer than 100 closed bars (or a degenerate tape): the
                    // labeled GBM fallback — never an unlabeled guess.
                    mc = await runSimulationAsync({
                        entry,
                        stopLoss,
                        takeProfits: tps,
                        explicitTargetsOnly: true,
                        direction: dirWord,
                        atr,
                        timeframe: ivl,
                        numSimulations,
                        maxSteps,
                    });
                    mc.mode = 'gbm_fallback';
                }
                let ruin: RuinRiskResult | null = null;
                if (ruinArgs && ruinSeries.length >= 20) {
                    ruin = calculateRuinRiskFromSeries(ruinSeries, ruinArgs.accountBalance, ruinArgs.positionSize);
                }
                content = monteCarloToMarkdown(mc, ruin ?? undefined, {
                    symbol: asSymbol(call.arguments.symbol, fallback),
                    direction: dirWord,
                    entry,
                    stopLoss,
                    takeProfits: tps,
                    atr,
                    timeframe: ivl,
                    maxSteps,
                    atrSource,
                });
                if (!ruinArgs && (priceOk(balRaw) || sizeRaw > 0 || levRaw > 0)) {
                    content += '\n(Ruin risk skipped: pass account_balance, position_size AND leverage together to run it.)';
                }
                break;
            }
            case 'get_setup_history_stats': {
                const symRaw = asSymbol(call.arguments.symbol, fallback);
                const coin = baseOf(symRaw);
                const dirArg = asString(call.arguments.direction).toUpperCase();
                const direction: 'Long' | 'Short' | undefined = dirArg === 'LONG' ? 'Long' : dirArg === 'SHORT' ? 'Short' : undefined;
                const simArg = asString(call.arguments.simulated).toLowerCase();
                const simMode: SimulationStatsMode = simArg === 'only' || simArg === 'simulated' || simArg === 'true' ? 'simulated' : simArg === 'all' ? 'all' : 'real';
                const allTrades = context.trades || [];
                const simulatedExcluded = simMode === 'real' ? countSimulatedTrades(allTrades) : 0;
                const buildStatsView = (mode: SimulationStatsMode) => {
                    const st = computeSetupClusterStats(coin, direction, undefined, allTrades, { simulationMode: mode });
                    const ciVal = st && st.winRate !== null && st.sample > 0 ? wilsonInterval95(st.wins, st.sample) : null;
                    return st
                        ? {
                            coin,
                            direction: direction ?? 'any',
                            sample: st.sample,
                            wins: st.wins,
                            losses: st.losses,
                            winRate: st.winRate !== null ? Math.round(st.winRate * 10000) / 100 : null,
                            wilson95: ciVal ? { low: Math.round(ciVal.low * 100000) / 1000, high: Math.round(ciVal.high * 100000) / 1000 } : null,
                            ...(st.sample < MIN_RATE_SAMPLE && st.winRate !== null
                                ? { thinSampleNote: `only ${st.sample} closed rows — below the ${MIN_RATE_SAMPLE} floor setup_base_rate quotes at; treat this rate as indicative, not measured (setup_base_rate refuses to answer at this size)` }
                                : {}),
                            avgR: st.avgR !== null ? Math.round(st.avgR * 100) / 100 : null,
                            lastOutcome: st.lastOutcome,
                            lastDate: st.lastDate ? st.lastDate.slice(0, 10) : null,
                            worstLesson: st.worstLesson,
                        }
                        : { coin, direction: direction ?? 'any', sample: 0, note: `No closed trades logged for ${coin}${direction ? ` ${direction}` : ''}.` };
                };
                const primaryView = buildStatsView(simMode);
                const simulatedView = simMode === 'simulated' ? primaryView : buildStatsView('simulated');
                content = JSON.stringify({
                    ...primaryView,
                    simulationMode: simMode,
                    simulatedExcluded,
                    simulatedView,
                }, null, 2);
                break;
            }
        default:
            throw new Error(`runSimulationTool: ${call.name} is not one of its tools`);
    }
    return { content, pagingTail: '' };
}
