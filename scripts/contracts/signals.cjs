'use strict';
/** Signals: how they are graded, how good they are, and when they are refused. */

const fs = require('fs');
const path = require('path');
const { installBrowser, ok, ROOT, installStorage, readDeskSources, loadModule } = require('./kit.cjs');

// Signals from start to end: which level is hit first, costs, the ledger and the exchange's data.
const checkSignalGrading = () => {
    const rv = loadModule('src/services/signals/signalResolver.ts');
    const nrr = loadModule('src/utils/netRiskReward.ts');
    const T0 = 1_000_000_000_000;
    const BAR = rv.SIGNAL_BAR_MS;
    const base = {
        direction: 'long', entry: 100, stop: 99, target: 103,
        emittedAt: T0, expiresAt: T0 + 3 * BAR,
    };
    const bar = (i, o, h, l, c) => ({ time: T0 + i * BAR, open: o, high: h, low: l, close: c });

    ok('signal: a long needs stop < entry < target',
        rv.bracketError({ entry: 100, stop: 101, target: 105 }, 'long') !== null
        && rv.bracketError({ entry: 100, stop: 99, target: 95 }, 'long') !== null
        && rv.bracketError({ entry: 100, stop: 99, target: 103 }, 'long') === null);
    ok('signal: a short needs target < entry < stop',
        rv.bracketError({ entry: 100, stop: 101, target: 95 }, 'short') === null
        && rv.bracketError({ entry: 100, stop: 99, target: 95 }, 'short') !== null);

    const feeR = rv.signalRoundTripCostR({ entry: 100, stop: 99 });
    ok('signal: round-trip cost is the ONE cost model (5 bps taker, no slippage)',
        Math.abs(feeR - 0.1) < 1e-9, String(feeR));
    ok('signal: the resolver cost equals netRiskReward for the same stop distance',
        Math.abs(feeR - (nrr.roundTripCostR({ stopDistancePct: 1 }).costR ?? -1)) < 1e-9,
        `${feeR} vs ${nrr.roundTripCostR({ stopDistancePct: 1 }).costR}`);

    const win = rv.resolveSignal(base, [
        bar(0, 101, 101, 100, 102),
        bar(1, 102, 103.5, 101, 103.2),
        bar(2, 103, 103.4, 102.5, 103),
    ], [], T0 + 3 * BAR);
    ok('signal: the target hit first is a win at the planned R:R',
        win && win.status === 'won' && Math.abs(win.grossR - 3) < 1e-9
        && Math.abs(win.outcomeR - 2.9) < 1e-9 && win.ambiguous === false,
        JSON.stringify(win));

    const loss = rv.resolveSignal(base, [
        bar(0, 101, 101, 100, 100.4),
        bar(1, 100.4, 100.6, 98.9, 99.2),
    ], [], T0 + 3 * BAR);
    ok('signal: the stop hit first is −1R before costs',
        loss && loss.status === 'lost' && loss.grossR === -1
        && Math.abs(loss.outcomeR + 1.1) < 1e-9);

    // A candle that opens beyond the stop fills at its open.
    const gapLoss = rv.resolveSignal(base, [
        bar(0, 101, 101, 100, 100.4),
        bar(1, 100.4, 100.6, 99.4, 99.8),
        bar(2, 98, 98.5, 97, 97.5),
    ], [], T0 + 3 * BAR);
    ok('signal: a stop bar that OPENED below the stop fills at the open — worse than −1R',
        gapLoss && gapLoss.status === 'lost'
        && gapLoss.exitPrice === 98
        && Math.abs(gapLoss.grossR - (98 - 100) / 1) < 1e-9
        && gapLoss.gapAdjusted === true && gapLoss.ambiguous === false,
        JSON.stringify(gapLoss));

    const shortBase = { direction: 'short', entry: 100, stop: 101, target: 97, emittedAt: T0, expiresAt: T0 + 3 * BAR };
    const shortGap = rv.resolveSignal(shortBase, [
        bar(0, 99.5, 100.4, 99, 100.2),
        bar(1, 101.8, 102, 101.5, 101.6),
    ], [], T0 + 3 * BAR);
    ok('signal: a short stop bar that OPENED above the stop fills at the open',
        shortGap && shortGap.status === 'lost' && shortGap.exitPrice === 101.8
        && Math.abs(shortGap.grossR - (100 - 101.8) / 1) < 1e-9 && shortGap.gapAdjusted === true,
        JSON.stringify(shortGap));

    // The open comes first, so when it is already beyond the stop, the stop was hit first even if the candle also
    // reached the target.
    const gapOrdered = rv.resolveSignal(base, [
        bar(0, 101, 101, 100, 102),
        bar(1, 96, 104, 95.5, 100),
    ], [], T0 + 3 * BAR);
    ok('signal: a bar that opened beyond the stop settles stop-at-the-open, NOT ambiguous',
        gapOrdered && gapOrdered.status === 'lost' && gapOrdered.ambiguous === false
        && gapOrdered.exitPrice === 96 && gapOrdered.gapAdjusted === true,
        JSON.stringify(gapOrdered));

    // In the candle that opens the trade the stop fills at its own price, because what came first can't be known.
    const triggerGap = rv.resolveSignal(base, [
        bar(0, 96, 104, 95.5, 100),
    ], [], T0 + 3 * BAR);
    ok('signal: on the trigger bar itself the stop fills at the stop price, never the gap open',
        triggerGap && triggerGap.status === 'lost' && triggerGap.exitPrice === 99
        && triggerGap.grossR === -1 && triggerGap.ambiguous === true && !triggerGap.gapAdjusted,
        JSON.stringify(triggerGap));

    // The same holds for one-minute candles.
    const gapMinutes = [
        { time: T0 + BAR, open: 100.5, high: 100.8, low: 100.2, close: 100.4 },
        { time: T0 + BAR + 60000, open: 100.4, high: 100.5, low: 99.5, close: 99.8 },
        { time: T0 + BAR + 120000, open: 96.5, high: 96.8, low: 96, close: 96.2 },
        { time: T0 + BAR + 180000, open: 96.2, high: 96.6, low: 96, close: 96.4 },
        { time: T0 + BAR + 240000, open: 96.4, high: 103.5, low: 96.2, close: 103 },
    ];
    const drilledGap = rv.resolveSignal(base, [
        bar(0, 101, 101, 100, 102),
        bar(1, 100.6, 103.4, 96, 100),
    ], gapMinutes, T0 + 3 * BAR);
    ok('signal: a 1m bar that opened below the stop fills at that open — stop at 96.5, not 99',
        drilledGap && drilledGap.status === 'lost' && drilledGap.path === '1m'
        && drilledGap.exitPrice === 96.5 && drilledGap.gapAdjusted === true
        && Math.abs(drilledGap.grossR - (96.5 - 100) / 1) < 1e-9,
        JSON.stringify(drilledGap));

    const bothNoDrill = rv.resolveSignal(base, [
        bar(0, 101, 101, 100, 102),
        bar(1, 102, 104, 98, 100),
    ], [], T0 + 3 * BAR);
    ok('signal: a bar containing both levels settles STOP-FIRST and says it was ambiguous',
        bothNoDrill && bothNoDrill.status === 'lost' && bothNoDrill.ambiguous === true
        && bothNoDrill.path === 'bar');

    const minutes = [];
    for (let i = 0; i < 5; i++) {
        minutes.push({
            time: T0 + BAR + i * rv.SIGNAL_DRILL_BAR_MS,
            open: 102, high: i === 3 ? 104 : 102.5, low: i === 1 ? 98 : 101.5, close: 102,
        });
    }
    const drilled = rv.resolveSignal(base, [
        bar(0, 101, 101, 100, 102),
        bar(1, 102, 104, 98, 100),
    ], minutes, T0 + 3 * BAR);
    ok('signal: a 1m drill-down orders the bar — stop at minute 1 beats target at minute 3',
        drilled && drilled.status === 'lost' && drilled.path === '1m' && drilled.ambiguous === false);

    const sameMinute = minutes.map(m => ({ ...m }));
    sameMinute[1] = { ...sameMinute[1], high: 104, low: 98 };
    const stillAmbiguous = rv.resolveSignal(base, [
        bar(0, 101, 101, 100, 102),
        bar(1, 102, 104, 98, 100),
    ], sameMinute, T0 + 3 * BAR);
    ok('signal: a 1m bar containing both is still unknowable — stop-first, ambiguous',
        stillAmbiguous && stillAmbiguous.status === 'lost' && stillAmbiguous.ambiguous === true
        && stillAmbiguous.path === '1m');

    const expired = rv.resolveSignal({ ...base, expiresAt: T0 + 2 * BAR }, [
        bar(0, 101, 101, 100, 100.6),
        bar(1, 100.6, 102, 100.4, 101),
        bar(2, 101, 120, 80, 119),
    ], [], T0 + 3 * BAR);
    ok('signal: at expiry the open call is marked to the last closed bar',
        expired && expired.status === 'expired' && Math.abs(expired.grossR - 1) < 1e-9
        && Math.abs(expired.outcomeR - 0.9) < 1e-9,
        JSON.stringify(expired));
    ok('signal: a bar closing after expiry is NEVER read (no lookahead)',
        expired && !expired.usedBarTimes.includes(T0 + 2 * BAR));

    const never = rv.resolveSignal(base, [
        bar(0, 101.5, 101.6, 101.1, 101.4),
        bar(1, 101.4, 102, 101.2, 101.8),
        bar(2, 101.8, 102.2, 101.5, 102),
    ], [], T0 + 3 * BAR);
    ok('signal: no entry touch is its own outcome, not a loss, and costs nothing',
        never && never.status === 'never_triggered' && never.outcomeR === 0 && never.feeR === 0);

    ok('signal: nothing has closed yet → still open, never a resolution',
        rv.resolveSignal(base, [bar(-1, 90, 120, 80, 100)], [], T0 + 60_000) === null
        && rv.resolveSignal(base, [bar(0, 101, 101, 100, 100.5)], [], T0 + 60_000) === null);

    const preEmission = rv.resolveSignal(base, [
        bar(-1, 101, 120, 80, 119),
        bar(0, 101, 101, 100, 100.5),
        bar(1, 100.5, 102, 100.2, 101.5),
        bar(2, 101.5, 102, 101.2, 101.8),
    ], [], T0 + 3 * BAR);
    ok('signal: a bar that OPENED before emission cannot fill or settle it',
        preEmission && preEmission.status === 'expired' && Math.abs(preEmission.grossR - 1.8) < 1e-9,
        JSON.stringify(preEmission));

    const rows = [
        { signal: { id: 'a', emittedAt: 1, expiresAt: 2, direction: 'long', entry: 1, stop: 0.9, target: 1.2, coin: 'X', evidenceRefs: [], dataHash: '', provider: '', model: '', promptVersion: '', source: 'signal', thesis: '' }, status: 'won', resolution: { outcomeR: 2, ambiguous: false }, gate: { status: 'pass' } },
        { signal: { id: 'b', emittedAt: 1, expiresAt: 2, direction: 'long', entry: 1, stop: 0.9, target: 1.2, coin: 'X', evidenceRefs: [], dataHash: '', provider: '', model: '', promptVersion: '', source: 'signal', thesis: '' }, status: 'lost', resolution: { outcomeR: -1, ambiguous: true }, gate: { status: 'refused' } },
        { signal: { id: 'c', emittedAt: 1, expiresAt: 2, direction: 'long', entry: 1, stop: 0.9, target: 1.2, coin: 'X', evidenceRefs: [], dataHash: '', provider: '', model: '', promptVersion: '', source: 'signal', thesis: '' }, status: 'never_triggered' },
    ];
    const sum = loadModule('src/services/signals/signalSummary.ts').summariseSignals(rows);
    ok('signal: the summary excludes no-entry calls from the hit rate but reports them',
        sum.hitRate === 0.5 && sum.neverTriggered === 1 && sum.expectancyR === 0.5
        && sum.ambiguityRate === 0.5);
    ok('signal: shadow-gate sides are means over their own resolved rows',
        sum.shadowPassedR === 2 && sum.shadowRefusedR === -1);

    // The ledger.
    installBrowser('ledger-user');
    const ledger = loadModule('src/services/signals/signalLedger.ts');
    ledger.__clearSignalLedgerForTests('ledger-user');
    const mkSignal = (id, emittedAt) => ({
        id, coin: 'BTCUSDT', direction: 'long', entry: 100, stop: 99, target: 103,
        emittedAt, expiresAt: emittedAt + BAR, evidenceRefs: ['get_market_packet'],
        dataHash: 'deadbeef', provider: 'p', model: 'm', promptVersion: 'v1',
        source: 'signal', thesis: 'a call',
    });
    const w1 = ledger.appendSignalEvent({ v: 1, type: 'emit', at: T0, id: 's1', signal: mkSignal('s1', T0) }, 'ledger-user');
    const w2 = ledger.appendSignalEvent({ v: 1, type: 'resolve', at: T0 + 1, id: 's1', resolution: { status: 'won', at: T0 + 1, grossR: 3, feeR: 0.14, outcomeR: 2.86, usedBarTimes: [], path: 'bar', ambiguous: false, crossCheck: 'agree', primarySource: 'okx' } }, 'ledger-user');
    const w3 = ledger.appendSignalEvent({ v: 1, type: 'resolve', at: T0 + 2, id: 's1', resolution: { status: 'lost', at: T0 + 2, grossR: -1, feeR: 0.14, outcomeR: -1.14, usedBarTimes: [], path: 'bar', ambiguous: false, crossCheck: 'agree', primarySource: 'okx' } }, 'ledger-user');
    const folded = ledger.readSignals('ledger-user');
    ok('ledger: emission then resolution folds into one row',
        w1.ok && w2.ok && folded.length === 1 && folded[0].status === 'won');
    ok('ledger: a second resolution is refused — history is not rewritten',
        w3.ok === false && /already resolved/.test(w3.error));
    const stored = ledger.readSignalEvents('ledger-user');
    let pruned = stored;
    for (let i = 0; i < ledger.MAX_SIGNALS + 1; i++) {
        pruned = ledger.pruneLedgerEvents([...pruned, { v: 1, type: 'emit', at: T0 + i, id: `bulk-${i}`, signal: mkSignal(`bulk-${i}`, T0 + i) }]);
    }
    ok('ledger: the cap drops whole oldest signals, never an isolated event',
        new Set(pruned.map(e => e.id)).size === ledger.MAX_SIGNALS
        && pruned.every(e => e.id !== 's1')
        && pruned.filter(e => e.id === `bulk-${ledger.MAX_SIGNALS}`).length === 1);

    // The exchange's data.
    const md = loadModule('src/services/signals/signalMarketData.ts');
    ok('venue: BTCUSDT maps to the OKX instrument, an unknown quote does not',
        md.okxInstId('BTCUSDT') === 'BTC-USDT' && md.okxInstId('ETH-USDC') === 'ETH-USDC'
        && md.okxInstId('BTCTRY') === null);
    const parsed = md.parseOkxCandles({
        code: '0',
        data: [
            ['100060', '2', '3', '1', '2.5', '1', '1', '1', '0'],
            ['100000', '1', '2', '0.5', '1.5', '1', '1', '1', '1'],
        ],
    });
    ok('venue: OKX parsing keeps closed bars only, ascending',
        parsed.length === 1 && parsed[0].time === 100000 && parsed[0].close === 1.5);
    ok('venue: OKX parsing keeps the volume the tracker reads',
        parsed[0].volume === 1);
    const primary = [{ time: 100000, open: 1, high: 2, low: 0.5, close: 1.5 }];
    ok('venue: the cross-check agrees, disagrees, or is unavailable — never a silent pass',
        md.crossCheckBars(primary, [{ time: 100000, open: 1, high: 2, low: 0.5, close: 1.5 }], [100000]) === 'agree'
        && md.crossCheckBars(primary, [{ time: 100000, open: 1, high: 2.1, low: 0.5, close: 1.5 }], [100000]) === 'disagree'
        && md.crossCheckBars(primary, null, [100000]) === 'unavailable'
        && md.crossCheckBars(primary, [{ time: 99999, open: 1, high: 2, low: 0.5, close: 1.5 }], [100000]) === 'unavailable');
    ok('venue: a tape starting after emission cannot settle it',
        md.tapeCoversEmission([{ time: 100001, open: 1, high: 2, low: 0.5, close: 1.5 }], 100000) === false
        && md.tapeCoversEmission([{ time: 99999, open: 1, high: 2, low: 0.5, close: 1.5 }], 100000) === true);

    // Checks before a signal is recorded.
    const svc = loadModule('src/services/signals/emitSignal.ts');
    const badBracket = svc.emitSignal({ coin: 'BTCUSDT', direction: 'long', entry: 100, stop: 101, target: 105, expiresInMinutes: 60, thesis: 'a real thesis', evidence: ['get_market_packet'] });
    ok('emit: an inverted plan is refused before anything is written',
        badBracket.ok === false && /long needs/.test(badBracket.error));
    const badExpiry = svc.emitSignal({ coin: 'BTCUSDT', direction: 'long', entry: 100, stop: 99, target: 103, expiresInMinutes: 5, thesis: 'a real thesis', evidence: ['get_market_packet'] });
    ok('emit: an expiry outside 15–1440 minutes is refused', badExpiry.ok === false && /between 15/.test(badExpiry.error));
    const noEvidence = svc.emitSignal({ coin: 'BTCUSDT', direction: 'long', entry: 100, stop: 99, target: 103, expiresInMinutes: 60, thesis: 'a real thesis', evidence: [] });
    ok('emit: evidence cannot be empty', noEvidence.ok === false && /evidence is required/.test(noEvidence.error));
    ok('emit: tool-like evidence refs must be real desk tools; prose is a citation',
        svc.shadowGrounding(['get_market_packet']).verdict === 'cited'
        && svc.shadowGrounding(['get_market_packet']).missing.length === 0
        && svc.shadowGrounding(['made_up_tool']).verdict === 'missing'
        && svc.shadowGrounding(['the 1h support at 64200']).verdict === 'cited'
        && svc.shadowGrounding([]).verdict === 'uncited');
};

// How good signals are, compared with chance.
const checkSignalAccuracy = () => {
    const acc = loadModule('src/services/signals/signalAccuracy.ts');
    const rv = loadModule('src/services/signals/signalResolver.ts');
    const BAR = rv.SIGNAL_BAR_MS;
    const T0 = 2_000_000_000_000;
    const bar = (i, close, high, low) => ({ time: T0 + i * BAR, open: close, high, low, close });
    const sig = { direction: 'long', entry: 100, stop: 99, target: 101, emittedAt: T0, expiresAt: T0 + 12 * BAR };

    const rising = [];
    let c = 100;
    for (let i = 0; i < 80; i += 1) {
        rising.push(bar(i, c, c * 1.002, c * 0.998));
        c *= 1.01;
    }
    const upBase = acc.baseRateFor(sig, rising);
    ok('accuracy: a trending tape gives a high same-levels base rate',
        !!upBase && upBase.samples > 0 && upBase.hitRate >= 0.9,
        JSON.stringify(upBase));

    const chop = [];
    for (let i = 0; i < 80; i += 1) chop.push(bar(i, 100, 102, 98));
    const chopBase = acc.baseRateFor(sig, chop);
    ok('accuracy: a bar containing both levels gives a ZERO base (stop-first)',
        !!chopBase && chopBase.samples > 0 && chopBase.hitRate === 0,
        JSON.stringify(chopBase));

    ok('accuracy: no risk distance → no baseline, never a fabricated 0',
        acc.baseRateFor({ ...sig, stop: 100 }, rising) === null
        && acc.baseRateFor(sig, [bar(0, 100, 101, 99)]) === null);

    const mkRow = (status, r, base) => ({
        signal: {
            id: `x-${Math.random()}`, coin: 'BTCUSDT', direction: 'long', entry: 100, stop: 99,
            target: 101, emittedAt: T0, expiresAt: T0 + BAR, evidenceRefs: [], dataHash: '',
            provider: '', model: '', promptVersion: '', source: 'signal', thesis: '',
        },
        status,
        resolution: {
            status, at: T0, grossR: r, feeR: 0.14, outcomeR: r, usedBarTimes: [], path: 'bar',
            ambiguous: false, crossCheck: 'agree', primarySource: 'okx',
            ...(base !== undefined ? { base: { samples: 50, hitRate: base, horizonBars: 12, riskPct: 0.01, rewardPct: 0.01 } } : {}),
        },
    });
    const scored = acc.scoreSignals([
        mkRow('won', 2, 0.4), mkRow('lost', -1, 0.4), mkRow('won', 2, 0.4), mkRow('lost', -1, 0.4),
    ]);
    ok('accuracy: hit rate is vs the mean base, and lift is the difference',
        scored.fills === 4 && scored.hitRate === 0.5 && scored.baseRate === 0.4
        && Math.abs(scored.lift - 0.1) < 1e-9 && scored.thin === true,
        JSON.stringify(scored));
    const noBase = acc.scoreSignals([mkRow('won', 2)]);
    ok('accuracy: a resolution without a stored baseline is not 0% — it is unmeasured',
        noBase.baseRate === null && noBase.lift === null && noBase.fills === 1);

    const summaries = loadModule('src/services/signals/signalSummary.ts').summariseSignals([mkRow('won', 2, 0.4), mkRow('lost', -1, 0.4)]);
    ok('accuracy: the feed summary carries the base and the lift',
        summaries.baseRate === 0.4 && summaries.hitRate === 0.5
        && Math.abs(summaries.lift - 0.1) < 1e-9, JSON.stringify(summaries));

    const serviceSrc = fs.readFileSync(path.join(ROOT, 'src/services/signals/settleSignals.ts'), 'utf8');
    const deskSrc = readDeskSources();
    ok('accuracy: the baseline is computed at settlement, where the tape already is',
        /baselineFor\(signal, tape\.candles\)/.test(serviceSrc));
    ok('accuracy: the next emission receipt carries the scorecard (the feedback leg)',
        /scorecard: signalScorecard\(s\.coin\)/.test(deskSrc));
};

// Pauses after losses.
const checkSignalPauses = () => {
    const prot = loadModule('src/services/signals/signalProtections.ts');

    const h = (outcomeR, settledAt) => ({ coin: 'BTC', direction: 'long', outcomeR, settledAt });
    const now = 10 * 60 * 60_000;
    const losing = [h(-1, now - 3 * 3600_000), h(-1, now - 2 * 3600_000), h(-1, now - 3600_000)];
    const cool = prot.signalProtectionVerdict(losing, { coin: 'BTC', direction: 'long', now });
    ok('protections: three straight losses cooldown the seat',
        cool.blocked && cool.rule === 'cooldown', JSON.stringify(cool));
    // After 5 hours the general pause of 6 hours still runs. After 7 hours the 12-hour pause for three stops on the
    // same coin and direction does.
    const afterGlobal = prot.signalProtectionVerdict(losing, { coin: 'BTC', direction: 'long', now: now + 7 * 3600_000 });
    ok('protections: the global cooldown expires; the family cooldown keeps a refuted family parked',
        afterGlobal.blocked && afterGlobal.rule === 'family-cooldown'
        && !prot.signalProtectionVerdict(losing, { coin: 'BTC', direction: 'long', now: now + 13 * 3600_000 }).blocked);
    const dd = [-3, -3, 1, -1, -1, 0.5, -1, -1].map((r, i) => h(r, now - (8 - i) * 60_000));
    const ddv = prot.signalProtectionVerdict(dd, { coin: 'BTC', direction: 'long', now });
    ok('protections: a −7.5R window trips the drawdown breaker',
        ddv.blocked && ddv.rule === 'drawdown', JSON.stringify(ddv));
    const flat = [1, -1, 1, -1, 1, -1, 1, -1].map((r, i) => h(r, now - (8 - i) * 60_000));
    const flatv = prot.signalProtectionVerdict(flat, { coin: 'BTC', direction: 'long', now });
    ok('protections: a full window that nets ≤ 0R retires the setup',
        flatv.blocked && flatv.rule === 'low-profit', JSON.stringify(flatv));
    ok('protections: no settled history blocks nothing',
        !prot.signalProtectionVerdict([], { coin: 'BTC', direction: 'long', now }).blocked);
};

// A refused signal is kept with its levels and graded like the others, so that the pauses themselves can be judged.
const checkRefusedSignals = () => {
    installStorage();
    localStorage.setItem('last_active_user', 'refusal-user');
    const ledger = loadModule('src/services/signals/signalLedger.ts');
    const base = {
        entry: 100, stop: 98, target: 104,
        emittedAt: 1000, expiresAt: 2000,
        rule: 'family-cooldown', reason: '2 stopouts on this family in the window',
    };
    const refuse = (id, over = {}) => ({
        v: 1, type: 'refuse', at: 1000, id, refusal: { ...base, id, coin: 'BTCUSDT', direction: 'long', ...over },
    });
    ok('refusal ledger: a refusal folds to an OPEN row with its own geometry',
        (() => {
            const rows = ledger.foldRefusals([refuse('r1')]);
            return rows.length === 1 && rows[0].status === 'open' && rows[0].refusal.rule === 'family-cooldown';
        })());
    ok('refusal ledger: the SIGNAL fold never sees a refusal — the tracker cannot adopt one',
        ledger.foldSignals([refuse('r1')]).length === 0);
    ok('refusal ledger: a second refuse with the same id is refused (history is not rewritten)',
        (() => {
            const first = ledger.appendSignalEvent(refuse('r1'));
            const second = ledger.appendSignalEvent(refuse('r1'));
            return first.ok && !second.ok;
        })());
    ok('refusal ledger: one resolution per refusal, and the fold carries it',
        (() => {
            const res = { v: 1, type: 'refuse_resolve', at: 9000, id: 'r1', refusalResolution: { at: 9000, outcome: 'would_win', grossR: 2, outcomeR: 1.9, rule: 'family-cooldown' } };
            const w = ledger.appendSignalEvent(res);
            const rows = ledger.foldRefusals(ledger.readSignalEvents());
            return w.ok && rows[0].status === 'would_win' && rows[0].resolution.outcomeR === 1.9
                && !ledger.appendSignalEvent(res).ok;
        })());
    ok('refusal ledger: refusals cap SEPARATELY — a chatty rule cannot push real signals out',
        (() => {
            const events = [{ v: 1, type: 'emit', at: 500, id: 'sig-1', signal: { ...base, id: 'sig-1', coin: 'ETHUSDT', direction: 'long', evidenceRefs: [], dataHash: 'x', provider: 'p', model: 'm', promptVersion: 'v', source: 'signal', thesis: 't' } }];
            for (let i = 0; i < ledger.MAX_REFUSALS + 5; i++) events.push(refuse(`r-cap-${i}`, { emittedAt: 1000 + i }));
            const pruned = ledger.pruneLedgerEvents(events);
            const emits = pruned.filter(e => e.type === 'emit').length;
            const refuses = pruned.filter(e => e.type === 'refuse').length;
            return emits === 1 && refuses === ledger.MAX_REFUSALS;
        })());
};

module.exports = [checkSignalGrading, checkSignalAccuracy, checkSignalPauses, checkRefusedSignals];
