'use strict';
/** Trades that August follows until they end. */

const { ok, loadModule } = require('./kit.cjs');

// A tracked trade: which exit came first, gaps, and how far price went for and against it.
const checkTrackedTrade = () => {
    const pt = loadModule('src/services/tracking/positionTracker.ts');
    const outcomes = loadModule('src/services/tracking/outcomeIndependence.ts');
    const queueRules = loadModule('src/services/tracking/diagnosisQueue.ts');
    const trackingTypes = loadModule('src/types/tracking.ts');
    const schema = loadModule('src/schemas/tracking.ts');
    const STEP = 5 * 60_000;
    const T0 = STEP * 100;
    const bar = (i, o, h, l, c, v = 1000) => ({
        time: T0 + i * STEP, open: o, high: h, low: l, close: c, volume: v,
    });
    const base = (over = {}) => ({
        id: 'pos-1',
        source: 'signal',
        sourceId: 'sig-1',
        symbol: 'BTCUSDT',
        direction: 'long',
        entry: 100,
        stop: 95,
        targets: [110],
        expiresAt: T0 + 50 * STEP,
        status: 'pending_entry',
        openedAt: T0,
        entryConfirmed: false,
        entryContext: { thesis: 'test thesis', evidenceRefs: [] },
        cursor: { lastClosedBarTime: 0, timeframe: '5m' },
        mfeR: null,
        maeR: null,
        mfePrice: null,
        maePrice: null,
        mfeAt: null,
        maeAt: null,
        barsRead: 0,
        gaps: [],
        tapeCoversWindow: true,
        timeline: [],
        timelineDownsampled: false,
        timelinePointsDropped: 0,
        context: [],
        contextDownsampled: false,
        version: 1,
        ...over,
    });
    const run = (position, bars, now, drill = []) =>
        pt.advancePosition({ position, bars, now, drill });
    const near = (a, b, eps = 1e-6) => typeof a === 'number' && Number.isFinite(a) && Math.abs(a - b) <= eps;

    // Target first, then the stop: the two terminal shapes and the R arithmetic.
    const winBars = [bar(0, 100, 101, 99, 100), bar(1, 100, 111, 100, 110)];
    const win = run(base(), winBars, T0 + 3 * STEP);
    ok('tracker: long target hit closes the position', win.closed && win.position.status === 'closed',
        JSON.stringify(win.position.status));
    ok('tracker: target exit is a win at the target', win.position.exit?.reason === 'target'
        && near(win.position.exit?.price, 110), JSON.stringify(win.position.exit));
    ok('tracker: gross R is the planned 2R', near(win.position.exit?.realizedR, 2),
        String(win.position.exit?.realizedR));
    ok('tracker: the signal cost is charged, so net is below gross',
        win.position.exit?.costR > 0 && win.position.exit?.netR < win.position.exit?.realizedR,
        JSON.stringify(win.position.exit));

    const lossBars = [bar(0, 100, 101, 99, 100), bar(1, 100, 101, 94, 95)];
    const loss = run(base(), lossBars, T0 + 3 * STEP);
    ok('tracker: stop hit closes at −1R gross', loss.position.exit?.reason === 'stop'
        && near(loss.position.exit?.realizedR, -1), JSON.stringify(loss.position.exit));

    // Both levels in one candle and no one-minute candles: the stop counts, and the trade is marked.
    const both = run(base(), [bar(0, 100, 111, 94, 100)], T0 + 2 * STEP);
    ok('tracker: same-candle both levels settles STOP-FIRST and says it was ambiguous',
        both.position.exit?.reason === 'stop'
        && both.position.exit?.sameCandle === 'stop-first'
        && both.position.exit?.ambiguous === true,
        JSON.stringify(both.position.exit));

    // With all one-minute candles the order is known: here the target came first.
    const drill = [
        { time: T0, open: 100, high: 111, low: 100, close: 110 },
        { time: T0 + 60_000, open: 110, high: 110, low: 105, close: 106 },
        { time: T0 + 120_000, open: 106, high: 106, low: 94, close: 95 },
        { time: T0 + 180_000, open: 95, high: 96, low: 94, close: 95 },
        { time: T0 + 240_000, open: 95, high: 95, low: 94, close: 95 },
    ];
    const ordered = run(base(), [bar(0, 100, 111, 94, 100)], T0 + 2 * STEP, drill);
    ok('tracker: a complete 1m drill orders the bar and records ordered-1m',
        ordered.position.exit?.reason === 'target'
        && ordered.position.exit?.sameCandle === 'ordered-1m'
        && ordered.position.exit?.ambiguous === false,
        JSON.stringify(ordered.position.exit));

    // A gap through the stop fills at the OPEN, not at the stop price.
    const gap = run(base(), [bar(0, 100, 101, 99, 100), bar(1, 90, 96, 89, 90)], T0 + 3 * STEP);
    ok('tracker: a gap through the stop fills at the open and is flagged',
        gap.position.exit?.reason === 'stop'
        && near(gap.position.exit?.price, 90)
        && gap.position.exit?.gapAtOpen === true
        && near(gap.position.exit?.realizedR, -2),
        JSON.stringify(gap.position.exit));

    // A trade that runs out closes at the last price. One that never opened is not a loss.
    const expire = run(base({ expiresAt: T0 + 2 * STEP }), [bar(0, 100, 101, 99, 100)], T0 + 3 * STEP);
    ok('tracker: expiry marks to the last close', expire.position.status === 'expired'
        && expire.position.exit?.reason === 'expiry', JSON.stringify(expire.position.exit));

    const never = run(base({ expiresAt: T0 + 2 * STEP }), [bar(0, 102, 103, 101, 102)], T0 + 3 * STEP);
    ok('tracker: an entry never touched is cancelled, not a loss',
        never.position.status === 'cancelled'
        && never.position.exit === undefined
        && never.position.discrepancy === 'entry never triggered',
        JSON.stringify({ status: never.position.status, exit: never.position.exit }));

    // The stop costs 1R, but the wick went further.
    const excursion = run(base(), [bar(0, 100, 101, 99, 100), bar(1, 100, 108, 94, 95)], T0 + 3 * STEP);
    ok('tracker: MFE is the best favourable R', near(excursion.position.mfeR, 1.6),
        String(excursion.position.mfeR));
    ok('tracker: MAE is the worst adverse R, signed negative',
        near(excursion.position.maeR, -1.2), String(excursion.position.maeR));

    // The stored path is limited. The points that decide stay, and it says how many were dropped.
    const longRun = Array.from({ length: 500 }, (_, i) => bar(i, 100, 101, 99, 100));
    const capped = run(base({ expiresAt: T0 + 1000 * STEP }), longRun, T0 + 501 * STEP);
    ok('tracker: the timeline is capped hard', capped.position.timeline.length <= trackingTypes.TRACKED_TIMELINE_MAX_POINTS
        && capped.position.timelineDownsampled === true
        && capped.position.timelinePointsDropped > 0,
        JSON.stringify({ n: capped.position.timeline.length, dropped: capped.position.timelinePointsDropped }));
    ok('tracker: the entry bar survives downsampling',
        capped.position.timeline.some(p => p.t === T0 && p.decisive),
        JSON.stringify(capped.position.timeline.slice(0, 2)));

    // An open trade goes on from its saved state, without a second entry or exit.
    const firstPass = run(base(), [bar(0, 100, 101, 99, 100), bar(1, 100, 102, 99, 101)], T0 + 3 * STEP);
    ok('tracker: an open position stays open after the first pass',
        firstPass.position.status === 'open' && firstPass.closed === false);
    const resumed = run(
        firstPass.position,
        [bar(0, 100, 101, 99, 100), bar(1, 100, 102, 99, 101), bar(2, 101, 108, 100, 107)],
        T0 + 4 * STEP,
    );
    ok('tracker: a resumed pass extends MFE and the path without a second exit',
        resumed.position.status === 'open'
        && near(resumed.position.mfeR, 1.6)
        && resumed.position.timeline.some(p => p.t === T0 + 2 * STEP)
        && resumed.position.exit === undefined,
        JSON.stringify({ status: resumed.position.status, mfe: resumed.position.mfeR }));

    // The trader can close at any price, and the fee still counts.
    const manual = pt.closePositionManually(firstPass.position, 105, T0 + 3 * STEP);
    ok('tracker: a manual close records the price and the cost',
        manual.status === 'closed' && manual.exit?.reason === 'manual'
        && near(manual.exit?.realizedR, 1)
        && manual.exit?.netR < 1,
        JSON.stringify(manual.exit));
    ok('tracker: a pending entry cannot be closed at a price it never filled',
        pt.closePositionManually(base(), 105).status === 'pending_entry');

    // A closed trade is not read again.
    const again = run(win.position, winBars, T0 + 3 * STEP);
    ok('tracker: a terminal position is not resolved twice',
        again.blocked === 'already-closed' && again.exitedNow === false
        && JSON.stringify(again.position.exit) === JSON.stringify(win.position.exit));

    // Candles that start after the entry window prove nothing.
    const late = run(base(), [bar(2, 100, 101, 99, 100)], T0 + 4 * STEP);
    ok('tracker: an incomplete tape stays open and says so',
        late.blocked === 'tape-incomplete' && late.position.tapeCoversWindow === false,
        JSON.stringify({ blocked: late.blocked, covers: late.position.tapeCoversWindow }));

    // A trade from the journal: the same exits, and only fees as costs.
    const journal = base({
        id: 'j-1', source: 'journal', sourceId: 'trade-1', status: 'open',
        entryConfirmed: true, expiresAt: undefined,
    });
    const jWin = run(journal, [bar(0, 100, 101, 99, 100), bar(1, 100, 111, 100, 110)], T0 + 3 * STEP);
    ok('tracker: a journal trade uses the journal cost model (slippage not modeled)',
        jWin.position.exit?.reason === 'target'
        && jWin.position.exit?.slippageModeled === false
        && jWin.position.exit?.costR > 0,
        JSON.stringify(jWin.position.exit));

    const jLadder = run(
        base({ id: 'j-2', source: 'journal', sourceId: 'trade-2', status: 'open', entryConfirmed: true, expiresAt: undefined, targets: [110, 120] }),
        [bar(0, 100, 101, 99, 100), bar(1, 115, 121, 114, 120)],
        T0 + 3 * STEP,
    );
    ok('tracker: a gapped TP1 improves the blended ladder exit',
        near(jLadder.position.exit?.price, 117.5)
        && near(jLadder.position.exit?.realizedR, 3.5)
        && jLadder.position.exit?.gapAtOpen === true,
        JSON.stringify(jLadder.position.exit));

    const jGap = run(journal, [bar(0, 100, 101, 99, 100), bar(1, 90, 96, 89, 90)], T0 + 3 * STEP);
    ok('tracker: a journal gap through the stop fills at the open',
        near(jGap.position.exit?.price, 90)
        && jGap.position.exit?.gapAtOpen === true
        && near(jGap.position.exit?.realizedR, -2),
        JSON.stringify(jGap.position.exit));

    const jExpire = run(
        base({ id: 'j-3', source: 'journal', sourceId: 'trade-3', status: 'open', entryConfirmed: true, targets: [120], expiresAt: T0 + 2 * STEP }),
        [bar(0, 100, 101, 99, 100)],
        T0 + 3 * STEP,
    );
    ok('tracker: a journal expiry marks to the last close',
        jExpire.position.status === 'expired'
        && jExpire.position.exit?.reason === 'expiry'
        && near(jExpire.position.exit?.realizedR, 0),
        JSON.stringify(jExpire.position.exit));

    const jBoth = run(journal, [bar(0, 100, 111, 94, 100)], T0 + 2 * STEP);
    ok('tracker: a journal same-candle both-hit is stop-first and ambiguous',
        jBoth.position.exit?.reason === 'stop'
        && jBoth.position.exit?.sameCandle === 'stop-first'
        && jBoth.position.exit?.ambiguous === true,
        JSON.stringify(jBoth.position.exit));

    // Which trades count as separate: not the ones that overlap, and not the same setup on the same day.
    const day1 = Date.UTC(2026, 0, 1, 0, 0);
    const day2 = Date.UTC(2026, 0, 2, 0, 0);
    const w = (id, setup, openedAt, closedAt) => ({ id, setupKey: setup, openedAt, closedAt });
    ok('independence: same setup on the same day is not independent',
        !outcomes.areIndependentOutcomes(w('a', 'breakout', day1, day1 + 3600_000), w('b', 'breakout', day1 + 7200_000, day1 + 10800_000)));
    ok('independence: the same setup on a different day is independent',
        outcomes.areIndependentOutcomes(w('a', 'breakout', day1, day1 + 3600_000), w('b', 'breakout', day2, day2 + 3600_000)));
    ok('independence: different setups on the same day are independent',
        outcomes.areIndependentOutcomes(w('a', 'breakout', day1, day1 + 3600_000), w('b', 'reversal', day1 + 7200_000, day1 + 10800_000)));
    ok('independence: overlapping holding windows are never independent',
        !outcomes.areIndependentOutcomes(w('a', 'a', day1, day1 + 7200_000), w('b', 'b', day1 + 3600_000, day1 + 10800_000)));
    // A day is one in the Philippines (UTC+8): 17:00Z and 01:00Z are the same day.
    ok('independence: the day boundary is PHT, not UTC',
        !outcomes.areIndependentOutcomes(
            w('a', 'breakout', Date.UTC(2026, 0, 1, 17, 0), Date.UTC(2026, 0, 1, 18, 0)),
            w('b', 'breakout', Date.UTC(2026, 0, 2, 1, 0), Date.UTC(2026, 0, 2, 2, 0)),
        ));
    ok('independence: only a terminal filled outcome has a window',
        outcomes.outcomeWindowOf(base({ status: 'open' })) === null
        && outcomes.outcomeWindowOf(win.position)?.id === 'pos-1');
    ok('independence: the 3-outcome threshold is a greedy independent set',
        outcomes.countIndependentOutcomes([
            w('a', 'breakout', day1, day1 + 3600_000),
            w('b', 'breakout', day2, day2 + 3600_000),
            w('c', 'reversal', Date.UTC(2026, 0, 3), Date.UTC(2026, 0, 3) + 3600_000),
        ]) === 3 && outcomes.MIN_INDEPENDENT_OUTCOMES === 3);

    // The queue for reviews drops nothing.
    const queue = Array.from({ length: 5 }, (_, i) => ({
        id: `q${i}`, tradeId: `t${i}`, queuedAt: i, attempts: 0, status: 'pending',
    }));
    const first = queueRules.selectDiagnosisBatch(queue, 3);
    const second = queueRules.selectDiagnosisBatch(first.remaining, 3);
    ok('queue: the per-pass cap delays, never drops',
        first.batch.length === 3 && first.remaining.length === 2
        && second.batch.length === 2 && second.remaining.length === 0,
        JSON.stringify({ first: first.batch.length, left: first.remaining.length, second: second.batch.length }));
    ok('queue: a done item is not re-diagnosed',
        queueRules.selectDiagnosisBatch([...queue, { id: 'done', tradeId: 't9', queuedAt: 9, attempts: 1, status: 'done' }], 9)
            .batch.every(item => item.status === 'pending'));
    ok('queue: a stale running item is requeued after a restart',
        queueRules.requeueStaleDiagnoses([
            { id: 'r1', tradeId: 't1', queuedAt: 0, startedAt: 0, attempts: 1, status: 'running' },
        ], 20 * 60_000).every(item => item.status === 'pending'));

    // The model's answer: a real one is read, a refusal writes nothing, and nonsense gives null.
    const answer = {
        outcome: 'loss',
        whatHappened: 'Price touched the entry, then sold through the stop before the target.',
        rootCause: 'The entry was late in a falling market.',
        whatShouldHaveBeenDone: 'Wait for a reclaim of the level before entering.',
        primaryChange: 'entry',
        lesson: 'Do not buy a level that is being sold through.',
        when: 'price is making lower highs into support',
        action: 'skip the long and wait for a reclaim',
        confidence: 72,
        evidenceRefs: ['get_market_packet'],
    };
    ok('diagnosis: a complete answer parses',
        schema.parseTrackedDiagnosisAnswer(answer)?.confidence === 72);
    ok('diagnosis: the honest decline writes nothing',
        schema.parseTrackedDiagnosisAnswer({ noLesson: true }) === null);
    ok('diagnosis: a malformed answer is null, never a fabricated lesson',
        schema.parseTrackedDiagnosisAnswer({ outcome: 'loss' }) === null);
    ok('diagnosis: the stored record carries provenance',
        schema.parseTrackedDiagnosis({
            ...answer, id: 'd1', tradeId: 'pos-1', source: 'signal',
            evidenceCount: 3, createdAt: new Date().toISOString(), tentative: true,
        })?.tradeId === 'pos-1');
    ok('position: a stored row missing its entry is refused',
        schema.parseTrackedPosition({ id: 'x', source: 'signal', status: 'open' }) === null);
};

// A signal becomes a tracked trade, and the ledger wins when the two differ.
const checkSignalAdoption = () => {
    const st = loadModule('src/services/tracking/signalTracking.ts');
    const STEP = 5 * 60_000;
    const T0 = STEP * 100;
    const signal = {
        id: 'sig-1',
        coin: 'BTCUSDT',
        direction: 'long',
        entry: 100,
        stop: 95,
        target: 110,
        emittedAt: T0,
        expiresAt: T0 + 50 * STEP,
        evidenceRefs: ['get_market_packet'],
        dataHash: 'abc12345',
        markAtEmit: 100,
        provider: 'prov-1',
        model: 'model-1',
        promptVersion: 'emit-signal-v1',
        source: 'signal',
        thesis: 'A test thesis',
    };
    const resolution = (over = {}) => ({
        status: 'won',
        at: T0 + 60 * 60_000,
        grossR: 2,
        feeR: 0.02,
        outcomeR: 1.98,
        usedBarTimes: [T0],
        path: 'bar',
        ambiguous: false,
        crossCheck: 'agree',
        primarySource: 'okx',
        triggeredAt: T0,
        exitAt: T0 + STEP,
        exitPrice: 110,
        ...over,
    });
    const row = (over = {}) => ({ signal, status: 'open', ...over });

    const position = st.trackedPositionFromSignal(signal);
    ok('signal adoption: a signal becomes a pending tracked position',
        position.id === 'signal-sig-1'
        && position.source === 'signal'
        && position.sourceId === 'sig-1'
        && position.status === 'pending_entry'
        && position.entry === 100 && position.stop === 95
        && position.targets.length === 1 && position.targets[0] === 110
        && position.openedAt === T0 && position.expiresAt === T0 + 50 * STEP
        && position.entryContext.thesis === 'A test thesis'
        && position.entryContext.evidenceRefs[0] === 'get_market_packet'
        && position.entryContext.model === 'model-1'
        && position.entryConfirmed === false);

    const won = st.applySignalResolution(position, row({
        status: 'won',
        resolution: resolution(),
    }));
    ok('signal adoption: the ledger resolution closes the position',
        won.changed && won.position.status === 'closed'
        && won.position.exit?.reason === 'target'
        && won.position.exit?.price === 110
        && won.position.exit?.realizedR === 2
        && won.position.exit?.costR === 0.02
        && won.position.exit?.netR === 1.98
        && won.position.exit?.slippageModeled === true,
        JSON.stringify(won.position.exit));
    ok('signal adoption: a matching ledger row is a no-op',
        st.applySignalResolution(won.position, row({ status: 'won', resolution: resolution() })).changed === false);

    const resigned = st.applySignalResolution(position, row({
        status: 'never_triggered',
        resolution: resolution({ status: 'never_triggered', grossR: 0, feeR: 0, outcomeR: 0, exitAt: undefined, exitPrice: undefined }),
    }));
    ok('signal adoption: never triggered cancels, with no exit and no diagnosis trade',
        resigned.changed && resigned.position.status === 'cancelled'
        && resigned.position.exit === undefined);

    const trackerHadLoss = {
        ...position,
        status: 'closed',
        closedAt: T0 + 2 * STEP,
        exit: {
            reason: 'stop', price: 95, at: T0 + STEP, sameCandle: 'single-level',
            ambiguous: false, gapAtOpen: false, barsRead: 2,
            realizedR: -1, costR: 0.02, netR: -1.02, slippageModeled: true,
        },
    };
    const ledgerWins = st.applySignalResolution(trackerHadLoss, row({ status: 'won', resolution: resolution() }));
    ok('signal adoption: the ledger wins a disagreement and records it',
        ledgerWins.changed
        && ledgerWins.position.status === 'closed'
        && ledgerWins.position.exit?.reason === 'target'
        && ledgerWins.position.exit?.price === 110
        && String(ledgerWins.position.discrepancy).includes('signal ledger resolved won'),
        JSON.stringify({ exit: ledgerWins.position.exit, discrepancy: ledgerWins.position.discrepancy }));

    const now = T0 + 48 * 60 * 60_000;
    ok('signal adoption: open calls are always adoptable',
        st.isSignalAdoptable(row(), now));
    ok('signal adoption: a resolved call is adoptable inside the 24h window',
        st.isSignalAdoptable(row({ status: 'won', resolution: resolution() }), T0 + 60 * 60_000));
    ok('signal adoption: an old resolved call is a ledger record, not a live position',
        st.isSignalAdoptable(row({ status: 'won', resolution: resolution() }), T0 + 25 * 60 * 60_000) === false);

    const bars = st.signalBarsToKlines([
        { time: T0, open: 100, high: 101, low: 99, close: 100, volume: 12 },
        { time: T0 + STEP, open: 100, high: 102, low: 100, close: 101 },
    ]);
    ok('signal adoption: venue volume survives, a missing volume is NaN not zero',
        bars[0].volume === 12 && Number.isNaN(bars[1].volume),
        JSON.stringify(bars.map(b => b.volume)));
};

module.exports = [checkTrackedTrade, checkSignalAdoption];
