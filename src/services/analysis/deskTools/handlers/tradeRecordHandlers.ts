import type { Kline } from '../../../../types/message';
import { getActiveUsername } from '../../../../utils/activeUser';
import { countedOutcome, isPartlyClosed } from '../../../../utils/countedResult';
import { getHarnessSettings } from '../../../../utils/harnessSettings';
import { RECENT_TRADES_WINDOW, buildRecentTradesBrief, selectRecentTrades, tallyLine } from '../../../../utils/recentTradesBrief';
import { baseOf } from '../../../../utils/symbol';
import { buildStrategyEdgeReport, loadProfileTrades } from '../../../journal/multiProfileTradeLog';
import { regimeMatches, regimeOf, tradesOnSetup } from '../../../learning/pastTrades/setupRecord';
import { getPaperAccount } from '../../../paper/PaperBrokerService';
import { paperEquity } from '../../../paper/paperCore';
import { readSignals, signalEndedAt } from '../../../signals/signalLedger';
import { type SimulationStatsMode, countSimulatedTrades, filterTradesBySimulationMode, isSimulatedTrade } from '../../../tracking/paperExecution';
import { rejectedResult } from '../toolResults';
import { asString, asSymbol, importMarketTools } from '../internal';
import type { DeskToolHandlers } from '../types';
import { resolveExistingTargetProfile } from './profileHandlers';
import * as jt from '../../journalTools';

/** Reads of the trader's journal. */
export const tradeRecordTools: DeskToolHandlers = {
    async setup_base_rate(call, context) {
        const wantCoin = asString(call.arguments.coin) || undefined;
        const wantDir = String(call.arguments.direction) === 'Long' ? 'Long'
            : String(call.arguments.direction) === 'Short' ? 'Short' : undefined;
        const wantFamily = asString(call.arguments.family) || undefined;
        const wantRegime = asString(call.arguments.regime) || undefined;
        const wantPlaybook = asString(call.arguments.playbook) || undefined;
        // Use the graded signals for the sample size and significance only when they fit the same filter and cover at
        // least as many trades as the journal. Otherwise the tool reads the journal rows itself. Signals have no family
        // or playbook.
        let signalWindows: Array<{ emittedAt: number; resolvedAt: number }> | undefined;
        let entryReturns: number[] | undefined;
        try {
            const journalMatchedCount = wantFamily || wantPlaybook
                ? -1
                : tradesOnSetup(context.trades ?? [], { coin: wantCoin, direction: wantDir }).filter(t => {
                    if (!wantRegime) return true;
                    const rec = regimeOf(t);
                    return rec !== null && regimeMatches(rec, jt.normaliseRegimeQuery(wantRegime));
                }).length;
            const normRegime = wantRegime ? jt.normaliseRegimeQuery(wantRegime) : undefined;
            const settled = readSignals().filter(r => {
                if (!r.resolution || r.resolution.status === 'never_triggered' || !Number.isFinite(r.resolution.outcomeR)) return false;
                if (wantCoin && baseOf(r.signal.coin) !== baseOf(wantCoin)) return false;
                if (wantDir && r.signal.direction !== wantDir.toLowerCase()) return false;
                if (normRegime) {
                    const sigRegime = r.signal.marketRegime?.trim().toLowerCase();
                    if (!sigRegime || !regimeMatches(sigRegime, normRegime)) return false;
                }
                return true;
            });
            if (settled.length > 0 && journalMatchedCount >= 0 && settled.length >= journalMatchedCount) {
                signalWindows = settled.map(r => ({ emittedAt: r.signal.emittedAt, resolvedAt: signalEndedAt(r) }));
                entryReturns = settled.map(r => r.resolution!.outcomeR);
            }
        } catch { /* ledger unavailable → fall back to matched journal rows */ }
        const content = jt.runSetupBaseRateTool(context.trades ?? [], {
            coin: wantCoin,
            direction: wantDir,
            family: wantFamily,
            regime: wantRegime,
            playbook: wantPlaybook,
            signalWindows,
            entryReturns,
        });
        return { content };
    },

    async risk_state(_call, context) {
        const paperAcct = await getPaperAccount().catch(() => null);
        const paperEq = paperAcct ? paperEquity(paperAcct, {}) : undefined;
        const content = jt.runRiskStateTool(context.trades ?? [], Date.now(), {
            paperPositions: paperAcct?.positions ?? [],
            paperEquityUsd: paperEq,
            preTradeHooks: getHarnessSettings().preTradeHooks,
        });
        return { content };
    },

    async meta_label(call, context, fallback) {
        // meta_label needs the coin's 1h tape for the regime read.
        const sym = asSymbol(call.arguments.coin ?? call.arguments.symbol, fallback);
        const candles = await (await importMarketTools()).fetchRecentForTools(sym, '1h', 120).catch(() => [] as Kline[]);
        const tps = Array.isArray(call.arguments.take_profits)
            ? call.arguments.take_profits.map((t: unknown) => Number(t)).filter((t: number) => Number.isFinite(t))
            : [];
        const content = await jt.runMetaLabelTool(context.trades ?? [], {
            coin: asString(call.arguments.coin) || baseOf(sym),
            direction: String(call.arguments.direction) === 'Short' ? 'Short' : 'Long',
            entry: Number(call.arguments.entry),
            stop: Number(call.arguments.stop_loss),
            takeProfits: tps,
            regimeApplies: typeof call.arguments.regime_applies === 'boolean' ? call.arguments.regime_applies : undefined,
        }, candles);
        return { content };
    },

    async playbook_attribution(_call, context) {
        return { content: jt.runPlaybookAttributionTool(context.trades ?? []) };
    },

    async get_trade_log(call, context) {
        const wantsRecords = call.arguments.records === true;
        const rawLimit = Number(call.arguments.limit);
        // A full record is about six times as long as a one-line row.
        const ceiling = wantsRecords ? 20 : 50;
        const defaultLimit = wantsRecords ? 5 : RECENT_TRADES_WINDOW;
        const limit = Number.isFinite(rawLimit)
            ? Math.max(1, Math.min(ceiling, Math.floor(rawLimit)))
            : defaultLimit;
        const filter = {
            coin: asString(call.arguments.coin) || undefined,
            outcome: asString(call.arguments.outcome) || undefined,
            strategy: asString(call.arguments.strategy) || undefined,
            since: asString(call.arguments.since) || undefined,
        };
        const profileArg = asString(call.arguments.profile).trim();
        let targetProfile = context.profileUsername?.trim() || '';
        if (profileArg.toLowerCase() === 'all') {
            targetProfile = 'all';
        } else if (profileArg) {
            const resolved = await resolveExistingTargetProfile(profileArg, context.profileUsername);
            if (!resolved.ok) return rejectedResult(call, `get_trade_log rejected: ${resolved.error}`);
            targetProfile = resolved.username;
        }
        const activeUsername = getActiveUsername() || 'default';
        const simArg = asString(call.arguments.simulated).toLowerCase();
        const simMode: SimulationStatsMode = simArg === 'only' || simArg === 'simulated' || simArg === 'true'
            ? 'simulated'
            : simArg === 'all'
                ? 'all'
                : simArg === 'real'
                    ? 'real'
                    : targetProfile ? 'all' : 'real';
        const loaded = targetProfile
            ? await loadProfileTrades(targetProfile, activeUsername, context.trades ?? [])
            : { scope: activeUsername, profiles: [activeUsername], trades: context.trades ?? [] };
        const allTrades = loaded.trades;
        const wantsEdges = call.arguments.include_strategy_edges === true
            || (call.arguments.include_strategy_edges !== false && Boolean(targetProfile));
        const simulatedExcluded = simMode === 'real' ? countSimulatedTrades(allTrades) : 0;
        const scopedTrades = filterTradesBySimulationMode(allTrades, simMode);
        // By the date it was logged, as the tool's description says. A trade can be decided days before it is logged.
        const rows = selectRecentTrades(scopedTrades, { ...filter, by: 'logged', limit });
        const strategyEdges = wantsEdges ? buildStrategyEdgeReport(scopedTrades) : undefined;
        if (wantsRecords) {
            // Everything a review needs. Only the notes can be very long, so they are cut, and the cut is shown.
            const content = JSON.stringify({
                ...(targetProfile ? { profile: loaded.scope, profiles: loaded.profiles } : {}),
                ...filter,
                limit,
                returned: rows.length,
                simulationMode: simMode,
                simulatedExcluded,
                ...(strategyEdges ? { strategyEdges } : {}),
                records: rows.map(t => ({
                    id: t.id,
                    ...(t.profileUsername ? { profileUsername: t.profileUsername } : {}),
                    planId: t.planId ?? null,
                    loggedAt: t.timestamp ?? null,
                    decidedAt: t.decidedAt ?? null,
                    outcomeResolvedAt: t.outcomeResolvedAt ?? null,
                    symbol: t.analysis?.coinName ?? null,
                    direction: t.analysis?.direction ?? null,
                    outcome: t.outcome,
                    ...(isPartlyClosed(t) ? { outcomeSoFar: countedOutcome(t) } : {}),
                    simulated: isSimulatedTrade(t),
                    fillAssumptions: t.fillAssumptions ?? t.analysis?.fillAssumptions ?? null,
                    entry: t.analysis?.entryPoints?.[0]?.price ?? null,
                    stopLoss: t.analysis?.stopLoss ?? null,
                    takeProfits: (t.analysis?.takeProfit ?? []).map(tp => tp.price),
                    leverage: t.leverage ?? null,
                    pnlAmount: t.pnlAmount ?? null,
                    pnlPercent: t.pnlPercent ?? null,
                    realizedR: t.realizedR ?? null,
                    costR: t.costR ?? null,
                    netR: t.netR ?? null,
                    maxAdverseExcursion: t.maxAdverseExcursion ?? null,
                    maxFavorableExcursion: t.maxFavorableExcursion ?? null,
                    resolutionRecord: t.resolutionRecord ?? null,
                    modelsUsed: t.modelsUsed ?? null,
                    strategy: t.analysis?.strategy ?? null,
                    confidence: t.analysis?.confidence ?? null,
                    tags: [
                        ...(t.mistakeTags ?? []),
                        ...(t.rootCauseClass ? [t.rootCauseClass] : []),
                    ],
                    notes: typeof t.postMortem === 'string' && t.postMortem.length > 600
                        ? `${t.postMortem.slice(0, 600)}… (${t.postMortem.length - 600} more chars)`
                        : (t.postMortem ?? null),
                })),
                ...(rows.length === 0
                    ? { note: 'No journal row matches that filter. That is not evidence of inactivity — only of no match.' }
                    : {}),
            }, null, 2);
            return { content };
        }
        const brief = buildRecentTradesBrief(rows);
        const simRows = simMode === 'simulated'
            ? rows
            : selectRecentTrades(filterTradesBySimulationMode(allTrades, 'simulated'), { ...filter, by: 'logged', limit });
        const simBrief = simMode === 'simulated' ? brief : buildRecentTradesBrief(simRows);
        const profileById = new Map(allTrades.map(t => [t.id, t.profileUsername]));
        const tagLine = (r: { id: string; line: string }): string => {
            const who = profileById.get(r.id);
            return loaded.scope === 'all' && who ? `[${who}] ${r.line}` : r.line;
        };
        const content = JSON.stringify({
            ...(targetProfile ? { profile: loaded.scope, profiles: loaded.profiles } : {}),
            ...filter,
            limit,
            returned: rows.length,
            simulationMode: simMode,
            simulatedExcluded,
            tally: tallyLine(brief, `Last ${rows.length} logged trades`),
            rows: brief.rows.map(tagLine),
            simulatedView: {
                returned: simRows.length,
                tally: tallyLine(simBrief, `Last ${simRows.length} simulated trades`),
                rows: simBrief.rows.map(tagLine),
            },
            ...(strategyEdges ? { strategyEdges } : {}),
            ...(rows.length === 0
                ? { note: 'No journal row matches that filter. That is not evidence of inactivity — only of no match.' }
                : {}),
        }, null, 2);
        return { content };
    },
};
