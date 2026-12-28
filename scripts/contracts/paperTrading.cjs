'use strict';
/** Paper orders and the cards for AI settings. */

const fs = require('fs');
const path = require('path');
const { ok, ROOT, readSource, readDeskSources, readDeskModule, loadModule, readChatSurface } = require('./kit.cjs');

// Cards for AI settings, paper orders, and statistics that keep simulated trades apart.
const checkPaperAndSettingCards = () => {
    const ai = loadModule('src/services/trade/aiSettingProposal.ts');
    const pe = loadModule('src/services/tracking/paperExecution.ts');
    const pt = loadModule('src/services/tracking/positionTracker.ts');
    const scs = loadModule('src/services/learning/pastTrades/setupRecord.ts');
    const wr = loadModule('src/services/learning/periodReviews/weekStats.ts');
    const mr = loadModule('src/services/learning/periodReviews/monthlyReport.ts');
    const jtools = loadModule('src/services/analysis/journalTools.ts');

    ai.__clearAiSettingChangesForTests();
    const badTarget = ai.checkAiSettingProposal({ target: 'unknown', value: true, reason: 'r', currentValue: false });
    const sameVal = ai.checkAiSettingProposal({ target: 'deskToolsEnabled', value: true, reason: 'r', currentValue: true });
    ok('phase4.7: aiSettingProposal refuses unknown target and unchanged value', badTarget.ok === false && sameVal.ok === false);

    const turnOff = ai.proposeAiSettingChange({ target: 'deskToolsEnabled', value: false, reason: 'tighten tools', currentValue: true });
    ok('phase4.7: turning OFF a capability is a tighten proposal',
        turnOff.ok === true && turnOff.proposal.direction === 'tighten' && ai.pendingAiSettingChange('deskToolsEnabled')?.id === turnOff.proposal.id);
    const confirmedOff = ai.confirmAiSettingChange('deskToolsEnabled', turnOff.proposal.id);
    ai.markAiSettingRevertWindow(turnOff.proposal.id, true, 1000);
    ok('phase4.7: confirm transitions proposal and opens a 60s revert window',
        !!confirmedOff && ai.aiSettingChangeStateOf(turnOff.proposal.id) === 'confirmed'
        && !!ai.aiSettingRevertOf(turnOff.proposal.id, 10_000)
        && ai.aiSettingRevertOf(turnOff.proposal.id, 61_001) === undefined);

    const turnOn = ai.proposeAiSettingChange({ target: 'hybridIntelligence', value: true, reason: 'enable hybrid', currentValue: false });
    ok('phase4.7: turning ON a capability is a loosen proposal',
        turnOn.ok === true && turnOn.proposal.direction === 'loosen');
    ai.__clearAiSettingChangesForTests();

    const entryFill = pe.computePaperEntryFill({ direction: 'Long', referencePrice: 100, barOpen: 101 });
    ok('phase6: paper entry fill models adverse gap-open + spread + slippage',
        entryFill.gapAdjusted === true && entryFill.fillPrice > 101 && entryFill.costBpsOneWay === 10);

    const stopExit = pe.computePaperExitFill({ direction: 'Long', exitKind: 'sl', referencePrice: 95, barOpen: 94 });
    ok('phase6: paper stop exit fills at adverse gap-open minus half-spread and slippage',
        stopExit.gapAdjusted === true && stopExit.fillPrice < 94);

    const paperR = pe.computePaperNetR({ entryPrice: 100, exitPrice: 104, stopPrice: 98, direction: 'Long' });
    const zeroCostR = pe.computePaperNetR({
        entryPrice: 100, exitPrice: 104, stopPrice: 98, direction: 'Long',
        assumptions: { feeBps: 0, spreadBps: 0, slippageBps: 0, gapFillMode: 'gap_open' },
    });
    ok('phase6: paper net R deducts round-trip fee + spread + slippage once from gross R, and zero bps gives netR === grossR',
        paperR.grossR === 2 && paperR.costR === 0.09 && paperR.netR === 1.91
        && zeroCostR.grossR === 2 && zeroCostR.costR === 0 && zeroCostR.netR === 2);

    const baseTracked = {
        id: 'journal-sim-1', source: 'journal', sourceId: 'sim-1', symbol: 'BTCUSDT',
        direction: 'long', entry: 100, stop: 98, targets: [104], status: 'open',
        openedAt: 1000, entryConfirmed: true, entryContext: { thesis: 'test', evidenceRefs: [] },
        cursor: { lastClosedBarTime: 1000, timeframe: '5m' },
        mfeR: 0, maeR: 0, mfePrice: 100, maePrice: 100, mfeAt: 1000, maeAt: 1000,
        barsRead: 1, gaps: [], tapeCoversWindow: true, timeline: [], timelineDownsampled: false,
        timelinePointsDropped: 0, context: [], contextDownsampled: false, version: 1,
    };
    const closedReal = pt.closePositionManually(baseTracked, 104, 2000);
    const closedSim = pt.closePositionManually({ ...baseTracked, simulated: true }, 104, 2000);
    ok('phase6: simulated tracked position models slippage on exit while real journal position keeps slippageModeled=false',
        closedReal.exit?.slippageModeled === false
        && closedSim.exit?.slippageModeled === true
        && (closedSim.exit?.price ?? 0) < 104);

    const nowIso = new Date().toISOString();
    const mkTrade = (id, outcome, simulated) => ({
        id, outcome, simulated, timestamp: nowIso, decidedAt: nowIso,
        pnlAmount: outcome === 'WIN' ? 100 : -50, pnlPercent: outcome === 'WIN' ? 2 : -1,
        realizedR: outcome === 'WIN' ? 2 : -1,
        analysis: {
            coinName: 'BTCUSDT', direction: 'Long', confidence: 'High', probability: 65,
            entryPoints: [{ price: '100', description: 'e' }], stopLoss: '98', takeProfit: [{ price: '104' }],
            marketConditions: {}, activeStrategies: [], validationWarnings: [], createdAt: nowIso,
            playbookId: 'trend_pullback',
        },
    });
    const mixed = [
        mkTrade('r1', 'WIN', false), mkTrade('r2', 'WIN', false), mkTrade('r3', 'LOSS', false),
        mkTrade('r4', 'WIN', false), mkTrade('r5', 'WIN', false),
        mkTrade('s1', 'LOSS', true), mkTrade('s2', 'LOSS', true), mkTrade('s3', 'LOSS', true),
    ];
    const realStats = scs.setupRecord({ coin: 'BTC', direction: 'Long' }, mixed);
    const simStats = scs.setupRecord({ coin: 'BTC', direction: 'Long' }, mixed, { simulationMode: 'simulated' });
    ok('phase6: setupRecord isolates simulated trades out of real stats by default',
        realStats?.sample === 5 && realStats?.wins === 4
        && simStats?.sample === 3 && simStats?.losses === 3);

    const weekReal = wr.buildWeekStats(mixed, Date.now());
    const monthReal = mr.buildMonthReport(mixed, Date.now());
    ok('phase6: weeklyReview and monthlyReport exclude simulated trades and report simulatedExcluded',
        weekReal.closed === 5 && weekReal.simulatedExcluded === 3
        && monthReal.whatHappened.closed === 5 && monthReal.simulatedExcluded === 3);

    const baseRateJson = JSON.parse(jtools.runSetupBaseRateTool(mixed, { coin: 'BTC', direction: 'Long' }));
    const simMixed = [
        ...mixed,
        mkTrade('s4', 'WIN', true), mkTrade('s5', 'WIN', true),
    ];
    const simBaseRateJson = JSON.parse(jtools.runSetupBaseRateTool(simMixed, { coin: 'BTC', direction: 'Long', simulationMode: 'simulated' }));
    const riskJson = JSON.parse(jtools.runRiskStateTool(simMixed));
    const attrJson = JSON.parse(jtools.runPlaybookAttributionTool(simMixed));
    ok('phase6: journalTools exclude simulated rows by default, forward simulationMode="simulated", and attach simulatedView on risk_state and playbook_attribution',
        baseRateJson.values?.sample === 5 && baseRateJson.values?.simulated_excluded === 3
        && simBaseRateJson.values?.sample === 5 && simBaseRateJson.values?.simulation_mode === 'simulated'
        && riskJson.values?.simulated_excluded === 5 && riskJson.simulatedView?.sample === 5
        && attrJson.simulatedView?.sample === 5);
};

// Paper trading: fees and fills, the two tools, and paper apart from live.
const checkPaperBroker = () => {
    const read = (rel) => readSource(rel);
    const readPaper = (...files) => files.map(f => read(`src/services/paper/${f}.ts`)).join('\n');
    const core = readPaper('paperCore', 'paperSizing', 'paperTick');
    const paperFunding = readPaper('paperFunding');
    const paperPrices = readPaper('PaperBrokerService', 'paperQuotes', 'paperMonitor');
    const journal = read('src/services/paper/paperJournal.ts');
    const desk = readDeskSources();
    const kinds = read('src/utils/toolKinds.ts');
    const surface = readChatSurface();
    const tradeFilters = read('src/components/journal/tradeLog/TradeFilters.tsx');
    const shared = readDeskModule('toolPrompts.ts');
    const skill = read('src/services/learning/skills/skillPlaybook.ts');
    const rejected = read('src/services/learning/rejectedFingerprints.ts');

    ok('paper: fee constants are maker 0.02% / taker 0.05%',
        /PAPER_MAKER_FEE_BPS\s*=\s*2\b/.test(core) && /PAPER_TAKER_FEE_BPS\s*=\s*5\b/.test(core));
    ok('paper: default risk walls are 1% / 10x / 3 positions / 3% daily kill-switch',
        /maxRiskPerTradePct:\s*1\.0/.test(core) && /maxLeverage:\s*10\b/.test(core)
        && /maxConcurrentPositions:\s*3\b/.test(core) && /dailyDrawdownKillSwitchPct:\s*3\.0/.test(core));
    ok('paper: the order vocabulary has exactly six actions',
        /'open_market',\s*'open_limit',\s*'modify_sl_tp',\s*'close',\s*'cancel',\s*'annotate',\s*\]/.test(core));
    ok('paper: no equity edit / reset / closed-trade delete action exists',
        !/resetPaper|setEquity|deleteClosed|editClosed|action:\s*'reset'/.test(desk));

    // Only the broker may save an account: anything else could write its own balance.
    ok('paper: only the broker saves a paper account',
        fs.readdirSync(path.join(ROOT, 'src'), { recursive: true })
            .filter(f => /\.tsx?$/.test(f)).map(f => `src/${f.replaceAll('\\', '/')}`)
            .filter(f => /\bpersistPaperAccount\b/.test(read(f))).sort().join()
            === 'src/services/paper/PaperBrokerService.ts,src/services/paper/paperAccountStore.ts');

    // Price must cross a limit, liquidation uses the mark price, and funding is paid by UTC hours.
    ok('paper: a buy limit requires low < limit and a sell limit high > limit',
        /range\.low\s*<\s*order\.limitPrice/.test(core) && /range\.high\s*>\s*order\.limitPrice/.test(core));
    ok('paper: liquidation is gated on markPrice, never a candle wick',
        /mark\s*<=\s*position\.liquidationPrice/.test(core)
        && /mark\s*>=\s*position\.liquidationPrice/.test(core));
    ok('paper: funding is what Binance settled, on every quote and tick the broker builds',
        /fetchFundingRateHistory\(/.test(paperFunding) && !/FUNDING_INTERVAL_MS|\* 8 \*/.test(paperFunding)
        && (paperPrices.match(/readPaperFunding\(|readFunding: readPaperFunding,/g) ?? []).length === 4);
    ok('paper: L2 depth is walked through the shared estimator with a flagged fallback',
        /estimateBookSlippage\(/.test(core) && /source:\s*'spread_fallback'/.test(core)
        && /source:\s*'price_fallback'/.test(core));

    ok('paper: both tool schemas are declared',
        /name:\s*'paper_account'/.test(desk) && /name:\s*'paper_order'/.test(desk));
    ok('paper: both names are always offered on the dock seat',
        /'paper_account',\s*'paper_order'/.test(readDeskModule('definitions.ts').slice(readDeskModule('definitions.ts').indexOf('INITIAL_DESK_TOOL_NAMES'), readDeskModule('definitions.ts').indexOf('LOAD_TOOLS_DEFINITION'))));
    ok('paper: both names are granted to the dock seat',
        /'paper_account',\s*'paper_order'/.test(kinds));
    ok('paper: both names are granted to the Chat seat',
        /'paper_account',\s*'paper_order'/.test(read('src/services/trade/chatSurface/surfaceTools.ts')));
    ok('paper: both tools have a dispatch case and a result budget',
        /async paper_account\([\s\S]*async paper_order\(/.test(readDeskModule('handlers/paperHandlers.ts'))
        && /paper_account:\s*2200/.test(desk) && /paper_order:\s*1600/.test(desk));
    const cacheable = loadModule('src/utils/toolKinds.ts').CACHEABLE_TOOLS;
    ok('paper: the write tool is NOT cacheable (a replayed fill would be a lie)',
        cacheable.has('get_order_book') && !cacheable.has('paper_order'));
    ok('paper: the frozen tool paragraph has ONE home and both builders import it',
        /PAPER_TRADING_PROMPT/.test(shared) && /PAPER_TRADING_PROMPT/.test(read('src/components/trade/chatPanel/useSeatPrompt.ts'))
        && /PAPER_TRADING_PROMPT/.test(surface));

    ok('paper: legacy rows default to live and the filter never overloads TradeSource',
        /paperSourceOf/.test(journal) && /isSimulatedTrade\(trade\)\s*\?\s*'paper'\s*:\s*'live'/.test(journal)
        && !/'paper'\s*\|\s*'live'/.test(read('src/utils/tradeSource.ts')));
    ok('paper: Trade Log relabels visible text but keeps all three stable testids',
        /trade-log-sim-filter-\$\{source\}/.test(tradeFilters) && /\['real', 'Live'\], \['simulated', 'Paper'\]/.test(tradeFilters));

    ok('learning: provenance is optional, recordedAt-carried and never hashed',
        /recordedAt:\s*string/.test(rejected) && /provenance/.test(rejected)
        && /fingerprint/.test(rejected));
    ok('learning: efficient-skill pruning keeps a threshold and preserves all four sections',
        /SKILL_PRUNE_MAX_CHARS\s*=\s*2800/.test(skill) && /pruneVerifiedSkill/.test(skill)
        && /missingPlaybookSections/.test(skill));

    ok('docs: the one-screen parity checklist is linked from docs/README.md',
        /\(PARITY\.md\)/.test(read('docs/README.md')));
};

module.exports = [checkPaperAndSettingCards, checkPaperBroker];
