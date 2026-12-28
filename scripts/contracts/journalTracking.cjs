'use strict';
/** From a row in the journal to its result and its review. */

const { ok, loadModule } = require('./kit.cjs');

// A trade in the journal: waiting, finished, and both joined into one row.
const checkJournalTracking = () => {
    const jt = loadModule('src/services/tracking/journalTracking.ts');
    const STEP = 5 * 60_000;
    const T0 = STEP * 1000;
    const analysis = {
        coinName: 'BTCUSDT',
        direction: 'Long',
        entryPoints: [{ price: '100' }],
        stopLoss: '95',
        takeProfit: [{ price: '110' }, { price: '120' }],
        strategy: 'breakout continuation',
        historicalCorrelation: '',
        detectedPatternFamily: 'breakout',
        confidence: 'High',
        probability: 72,
        rrRatio: 2,
        validityDurationMinutes: 240,
        marketConditions: {
            pattern: 'breakout', candleBehavior: '', timeframeAlignment: '',
            rsi: '', macd: '', sentiment: '',
        },
        createdAt: new Date(T0).toISOString(),
    };
    const trade = {
        id: 'trade-1',
        source: 'manual',
        analysis,
        outcome: 'PENDING',
        timestamp: new Date(T0).toISOString(),
        decidedAt: new Date(T0).toISOString(),
        planId: 'btc-plan-1',
        leverage: 10,
        investmentAmount: 1000,
        suggestedRiskUsd: 50,
        suggestedNotionalUsd: 500,
        modelsUsed: { 'prov-1': 'model-1' },
        promptVersion: 'prompt-v1',
        sourceRunId: 'run-1',
    };

    const position = jt.trackedPositionFromJournalTrade(trade);
    ok('journal: a PENDING row becomes a tracked plan',
        position?.id === 'journal-trade-1'
        && position.source === 'journal'
        && position.sourceId === 'trade-1'
        && position.symbol === 'BTCUSDT'
        && position.direction === 'long'
        && position.entry === 100 && position.stop === 95
        && position.targets.length === 2 && position.targets[1] === 120
        && position.status === 'pending_entry'
        && position.entryConfirmed === false
        && position.expiresAt === T0 + 240 * 60_000
        && position.entryContext.family === 'breakout'
        && position.entryContext.provider === 'prov-1'
        && position.entryContext.model === 'model-1'
        && position.entryContext.runId === 'run-1'
        && position.cursor.lastClosedBarTime === T0 + STEP,
        JSON.stringify(position && { id: position.id, expires: position.expiresAt }));

    ok('journal: a plan without a usable direction/levels is refused',
        jt.trackedPositionFromJournalTrade({ ...trade, analysis: { ...analysis, direction: 'Neutral' } }) === null
        && jt.trackedPositionFromJournalTrade({ ...trade, analysis: { ...analysis, takeProfit: [] } }) === null);

    const closed = {
        ...position,
        status: 'closed',
        closedAt: T0 + 2 * STEP,
        mfeR: 2.2,
        maeR: -0.5,
        exit: {
            reason: 'target', price: 110, at: T0 + STEP, sameCandle: 'single-level',
            ambiguous: false, gapAtOpen: false, barsRead: 2,
            realizedR: 2, costR: 0.02, netR: 1.98, slippageModeled: false,
        },
    };
    const settlement = jt.journalSettlementFromPosition(closed);
    ok('journal: a target exit settles WIN with R, costs and raw excursions',
        settlement?.outcome === 'WIN'
        && settlement.realizedR === 2
        && settlement.costR === 0.02
        && settlement.netR === 1.98
        && settlement.exitPrice === 110
        && settlement.excursions?.mfePercent === 11
        && settlement.excursions?.maePercent === 2.5
        && settlement.resolvedAt === new Date(T0 + 2 * STEP).toISOString(),
        JSON.stringify(settlement));

    const stopped = jt.journalSettlementFromPosition({
        ...closed,
        exit: { ...closed.exit, reason: 'stop', price: 95, realizedR: -1, costR: 0.02, netR: -1.02 },
    });
    ok('journal: a stop exits is a LOSS', stopped?.outcome === 'LOSS');
    const expiryWin = jt.journalSettlementFromPosition({
        ...closed,
        exit: { ...closed.exit, reason: 'expiry', price: 101, realizedR: 0.2 },
    });
    const expiryLoss = jt.journalSettlementFromPosition({
        ...closed,
        exit: { ...closed.exit, reason: 'expiry', price: 99, realizedR: -0.2 },
    });
    ok('journal: an expiry follows the tape R sign',
        expiryWin?.outcome === 'WIN' && expiryLoss?.outcome === 'LOSS');
    ok('journal: no exit means no settlement',
        jt.journalSettlementFromPosition({ ...position }) === null);

    const settled = {
        ...trade,
        timestamp: new Date(T0 + 3600_000).toISOString(),
        outcome: 'WIN',
        outcomeResolvedAt: new Date(T0 + 2 * STEP).toISOString(),
        resolutionSource: 'tracker',
        realizedR: 2,
        rSource: 'tracker',
        maxAdverseExcursion: -5,
        maxFavorableExcursion: 10,
        excursionSource: 'tracker',
        pnlAmount: 100,
    };
    const merged = jt.mergePendingJournalRow(trade, settled);
    ok('journal: settlement merges over PENDING without losing the plan',
        merged.id === trade.id
        && merged.timestamp === trade.timestamp
        && merged.decidedAt === trade.decidedAt
        && merged.analysis === trade.analysis
        && merged.planId === 'btc-plan-1'
        && merged.sourceRunId === 'run-1'
        && merged.suggestedRiskUsd === 50
        && merged.outcome === 'WIN'
        && merged.outcomeResolvedAt === settled.outcomeResolvedAt
        && merged.resolutionSource === 'tracker'
        && merged.realizedR === 2
        && merged.rSource === 'tracker'
        && merged.maxFavorableExcursion === 10,
        JSON.stringify({ timestamp: merged.timestamp, outcome: merged.outcome }));

    ok('journal: settled means no tracker write is needed',
        jt.isJournalSettled('WIN') && jt.isJournalSettled('LOSS')
        && jt.isJournalSettled('ENTRY_NOT_HIT') && jt.isJournalSettled('SKIPPED')
        && jt.isJournalSettled('PENDING') === false);
};

// The trade review: the result comes from the prices, never from the model.
const checkTradeReview = () => {
    const dp = loadModule('src/services/tracking/diagnosisPacket.ts');
    const schema = loadModule('src/schemas/tracking.ts');
    const lessons = loadModule('src/utils/lessonClause.ts');
    const STEP = 5 * 60_000;
    const T0 = STEP * 1000;
    const timeline = [
        { t: T0, o: 100, h: 101, l: 99, c: 100, decisive: true },
        { t: T0 + STEP, o: 100, h: 111, l: 100, c: 110, decisive: true },
    ];
    const exit = {
        reason: 'target', price: 110, at: T0 + STEP, sameCandle: 'single-level',
        ambiguous: false, gapAtOpen: false, barsRead: 2,
        realizedR: 2, costR: 0.02, netR: 1.98, slippageModeled: true,
    };
    const position = {
        id: 'signal-s1', source: 'signal', sourceId: 's1', symbol: 'BTCUSDT',
        direction: 'long', entry: 100, stop: 95, targets: [110],
        openedAt: T0, entryConfirmed: false,
        entryContext: {
            thesis: 'breakout above the shelf',
            evidenceRefs: ['get_market_packet'],
            provider: 'prov-1', model: 'model-1', promptVersion: 'emit-v1',
            injectedSkills: ['skill-a'],
            snapshot: { confidence: 'High', probability: 72 },
        },
        status: 'closed', closedAt: T0 + 2 * STEP, barsRead: 2, gaps: [],
        tapeCoversWindow: true, mfeR: 2.2, maeR: -0.5,
        mfePrice: 111, maePrice: 97.5, mfeAt: T0 + STEP, maeAt: T0,
        timeline, timelineDownsampled: false, timelinePointsDropped: 0,
        context: [], contextDownsampled: false, exit, version: 1,
    };
    const signalRow = {
        signal: {
            id: 's1', coin: 'BTCUSDT', direction: 'long', entry: 100, stop: 95, target: 110,
            emittedAt: T0, expiresAt: T0 + 50 * STEP, evidenceRefs: ['get_market_packet'],
            dataHash: 'abc', provider: 'prov-1', model: 'model-1', promptVersion: 'emit-v1',
            source: 'signal', thesis: 'breakout above the shelf',
        },
        status: 'won',
        resolution: {
            status: 'won', at: T0 + 3600_000, grossR: 2, feeR: 0.02, outcomeR: 1.98,
            usedBarTimes: [T0, T0 + STEP], path: 'bar', ambiguous: false,
            crossCheck: 'agree', primarySource: 'okx', exitAt: T0 + STEP, exitPrice: 110,
            base: { samples: 37, hitRate: 0.42, horizonBars: 10, riskPct: 5, rewardPct: 10 },
        },
        gate: { status: 'pass', at: T0, confidenceCap: 1, reason: 'ok' },
        grounding: { at: T0, verdict: 'cited', missing: [] },
    };
    const journalRow = {
        id: 'trade-1', source: 'manual', outcome: 'WIN',
        timestamp: new Date(T0).toISOString(), decidedAt: new Date(T0).toISOString(),
        analysis: {
            strategy: 'breakout continuation', confidence: 'High', probability: 72,
            gate: { status: 'evaluated', confidenceCap: 0.7, skillCeiling: 0.8, warnings: ['stop wide'] },
        },
        resolutionSource: 'tracker', marketRegime: 'trending', marketRegimeSource: 'snapshot',
        followedPlan: true, suggestedRiskUsd: 50, suggestedNotionalUsd: 500,
        suggestedSizeReason: 'risk 50', modelStatedRiskUsd: 100,
        benchmark: {
            benchmarkSymbol: 'BTCUSDT', benchmarkPct: 1.2, tradePct: 10,
            alphaPct: 8.8, windowMs: 10 * 60_000,
        },
    };
    const context = [{
        at: T0 + STEP, timeframe: '1h', open: 100, high: 112, low: 99, close: 110,
        volume: 1234,
        indicators: { ema20: 99, ema50: 98, rsi14: 55, atrPercent: 1.2 },
        funding: 0.0001, openInterest: 1000000,
    }];

    ok('diagnosis: a journal WIN overrides a tracker stop',
        dp.authoritativeOutcome({ ...position, exit: { ...exit, reason: 'stop' } }, journalRow, null) === 'win');
    ok('diagnosis: a signal loss is a loss',
        dp.authoritativeOutcome(position, null, { ...signalRow, status: 'lost' }) === 'loss');
    ok('diagnosis: a signal expiry follows the net R',
        dp.authoritativeOutcome(position, null, {
            ...signalRow, status: 'expired',
            resolution: { ...signalRow.resolution, outcomeR: 0.2 },
        }) === 'win'
        && dp.authoritativeOutcome(position, null, {
            ...signalRow, status: 'expired',
            resolution: { ...signalRow.resolution, outcomeR: -0.2 },
        }) === 'loss');
    ok('diagnosis: a target is a win, a stop a loss, an expiry near flat a breakeven',
        dp.authoritativeOutcome(position) === 'win'
        && dp.authoritativeOutcome({ ...position, exit: { ...exit, reason: 'stop' } }) === 'loss'
        && dp.authoritativeOutcome({ ...position, exit: { ...exit, reason: 'expiry', netR: -0.02 } }) === 'breakeven');

    ok('diagnosis: thin/gappy/ambiguous records are tentative',
        dp.diagnosisIsTentative({ ...position, barsRead: 10 }) === false
        && dp.diagnosisIsTentative(position) === true // 2 bars is thin
        && dp.diagnosisIsTentative({ ...position, barsRead: 10, gaps: [T0] }) === true
        && dp.diagnosisIsTentative({ ...position, barsRead: 10, exit: { ...exit, ambiguous: true } }) === true
        && dp.diagnosisIsTentative({ ...position, barsRead: 10, tapeCoversWindow: false }) === true);

    const packet = dp.diagnosisPacket({ position, outcome: 'win', signalRow, journalRow, context });
    ok('diagnosis: the packet states the authoritative outcome and R',
        packet.includes('OUTCOME (authoritative): WIN')
        && packet.includes('R: +2.00R gross · +0.02R cost · +1.98R net'));
    ok('diagnosis: the packet carries MFE/MAE and the hold window',
        packet.includes('MFE +2.20R at 111')
        && packet.includes('MAE -0.50R at 97.5')
        && packet.includes('HOLD:'));
    ok('diagnosis: the packet carries the journal plan, gate, regime and benchmark',
        packet.includes('PLAN (journal): breakout continuation')
        && packet.includes('GATE: evaluated at a 70% cap')
        && packet.includes('REGIME: trending (snapshot)')
        && packet.includes('PLAN FOLLOWED: yes')
        && packet.includes('BENCHMARK: vs BTCUSDT 1.20% · trade 10.00% · alpha 8.80%'));
    ok('diagnosis: the packet carries the signal thesis, evidence and base rate',
        packet.includes('SIGNAL THESIS: breakout above the shelf')
        && packet.includes('SIGNAL EVIDENCE: get_market_packet')
        && packet.includes('BASE RATE (same levels): 42.0% over 37 entries'));
    ok('diagnosis: the packet carries the context at close',
        packet.includes('1h: close 110')
        && packet.includes('vol 1234.00')
        && packet.includes('EMA20 99')
        && packet.includes('RSI14 55.00')
        && packet.includes('ATR 1.20%')
        && packet.includes('funding 0.0100%')
        && packet.includes('OI 1000000.00 USDT'));
    ok('diagnosis: the packet carries the path and its decisive marks',
        packet.includes('PATH (2 stored points')
        && packet.includes('O100 H101 L99 C100 *')
        && packet.includes('O100 H111 L100 C110 *'));

    const noFacts = dp.diagnosisPacket({
        position: { ...position, entryContext: { thesis: 'x', evidenceRefs: [] } },
        outcome: 'loss',
        context: [],
    });
    ok('diagnosis: absent facts are named, never filled',
        noFacts.includes('BENCHMARK: never measured') === false // no journal row, so no line at all
        && noFacts.includes('CONTEXT AT CLOSE (higher timeframes') && noFacts.includes('not captured')
        && noFacts.includes('SIGNAL EVIDENCE') === false);

    const refusal = dp.refusalDiagnosis(
        { id: 'diag-x', tradeId: 't-x', source: 'signal', queuedAt: T0, attempts: 0, status: 'pending' },
        position,
        'win',
        'thin-tape',
        'the tape covers 0 bars',
    );
    ok('diagnosis: a refusal is a stored, parseable audit row',
        refusal.refusal === 'thin-tape'
        && refusal.tentative === true
        && refusal.confidence === 0
        && schema.parseTrackedDiagnosis(refusal)?.refusal === 'thin-tape',
        JSON.stringify(refusal));

    const text = dp.renderDiagnosisPostMortem({
        ...refusal,
        refusal: undefined,
        whatHappened: 'Price swept the shelf, reclaimed it, and ran to the target.',
        rootCause: 'The entry caught the reclaim, not the first break.',
        whatShouldHaveBeenDone: 'No change.',
        lesson: 'Wait for the reclaim before entering a shelf break.',
        when: 'price breaks a shelf and reclaims it on the close',
        action: 'enter on the reclaim, not the break',
    });
    const clauses = lessons.parseLessonClauses(text);
    ok('diagnosis: the rendered note keeps the existing readers working',
        text.includes('Lesson: Wait for the reclaim')
        && clauses.length > 0
        && clauses[0].when.includes('price breaks a shelf'),
        JSON.stringify(clauses));
};

// The last trade review is given to later turns, in the chat, in an analysis and with a new signal. A refusal to review
// is not a lesson, and another coin's lesson is never used.
const checkLastReview = () => {
    const db = loadModule('src/services/tracking/diagnosisBrief.ts');
    const pos = (id, symbol) => ({ id, symbol });
    const diag = (id, over) => ({
        tradeId: id, outcome: 'loss', primaryChange: 'stop placement',
        lesson: 'Wait for the reclaim', when: 'price breaks a shelf',
        createdAt: '2026-11-01T00:00:00.000Z', ...over,
    });
    const positions = [pos('t1', 'BTCUSDT'), pos('t2', 'ETHUSDT')];

    ok('brief: no diagnosis for the instrument is no block',
        db.latestDiagnosisBrief([], positions, 'BTCUSDT') === null
        && db.latestDiagnosisBrief([diag('t1', {})], positions, '') === null);
    ok('brief: the OTHER instrument is never borrowed',
        db.latestDiagnosisBrief([diag('t2', {})], positions, 'BTCUSDT') === null);
    ok('brief: a refusal is a record, not a lesson — it is skipped even when newest',
        db.latestDiagnosisBrief(
            [diag('t1', { createdAt: '2026-11-05T00:00:00.000Z', refusal: { reason: 'thin tape' } }), diag('t1', {})],
            positions, 'BTCUSDT',
        )?.at === '2026-11-01T00:00:00.000Z');
    ok('brief: with two real diagnoses the newest answers',
        db.latestDiagnosisBrief(
            [diag('t1', {}), diag('t1', { createdAt: '2026-11-04T00:00:00.000Z', lesson: 'Newer lesson' })],
            positions, 'btcusdt',
        )?.lesson === 'Newer lesson');
    const long = db.latestDiagnosisBrief([diag('t1', { lesson: 'x'.repeat(400) })], positions, 'BTCUSDT');
    ok('brief: the lesson is a receipt line, clipped, not the whole note',
        long.lesson.length === 160 && long.lesson.endsWith('…'), JSON.stringify(long.lesson.slice(-8)));
};

module.exports = [checkJournalTracking, checkTradeReview, checkLastReview];
