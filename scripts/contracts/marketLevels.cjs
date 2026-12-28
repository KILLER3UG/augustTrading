'use strict';
/** Sessions, volume profile, VWAP, order flow and price levels, on candles made by hand. */

const { ok, loadModule, candle } = require('./kit.cjs');

// One rule for when a day, week and month begin.
const checkSessions = () => {
    const sc = loadModule('src/services/market/sessionConvention');
    const NOON = Date.UTC(2026, 10, 5, 12); // Thu 2026-11-05 12:00 UTC
    ok('session: utcDayStart floors to 00:00 UTC', sc.utcDayStart(NOON) === Date.UTC(2026, 10, 5, 0));
    ok('session: utcWeekStart lands on Monday 00:00 UTC',
        sc.utcWeekStart(NOON) === Date.UTC(2026, 10, 2, 0) && new Date(sc.utcWeekStart(NOON)).getUTCDay() === 1);
    ok('session: utcMonthStart is the 1st', sc.utcMonthStart(NOON) === Date.UTC(2026, 10, 1));
    const novWindows = sc.sessionWindowsForDay(NOON);
    ok('session: November (GMT/EST winter) shifts London and NY +1h, Asia never moves',
        novWindows[0].startMs === Date.UTC(2026, 10, 5, 0)
        && novWindows[1].startMs === Date.UTC(2026, 10, 5, 8) // 07:00 BST base + 1 winter hour
        && novWindows[2].startMs === Date.UTC(2026, 10, 5, 14));
    const julWindows = sc.sessionWindowsForDay(Date.UTC(2026, 6, 5, 12));
    ok('session: July (BST/EDT summer) keeps the base hours',
        julWindows[1].startMs === Date.UTC(2026, 6, 5, 7) && julWindows[2].startMs === Date.UTC(2026, 6, 5, 13));
    ok('session: a bar in the London/NY overlap labels NY (SessionService priority)',
        sc.sessionOfMs(Date.UTC(2026, 10, 5, 15)) === 'new_york'
        && sc.sessionOfMs(Date.UTC(2026, 10, 5, 4)) === 'asian'
        && sc.sessionOfMs(Date.UTC(2026, 10, 5, 11)) === 'london');
    ok('session: initial balance is 00:00–01:00 UTC',
        sc.initialBalanceWindow(NOON).endMs - sc.initialBalanceWindow(NOON).startMs === 3_600_000);
    const prev = sc.previousPeriods(NOON);
    ok('session: previous day/week/month ranges are the prior calendar periods',
        prev.prev_day.startMs === Date.UTC(2026, 10, 4, 0) && prev.prev_day.endMs === Date.UTC(2026, 10, 5, 0)
        && prev.prev_week.startMs === Date.UTC(2026, 9, 26, 0) && prev.prev_week.endMs === Date.UTC(2026, 10, 2, 0)
        && prev.prev_month.startMs === Date.UTC(2026, 9, 1, 0) && prev.prev_month.endMs === Date.UTC(2026, 10, 1, 0));
};

// The most traded price is known by construction.
const checkVolumeProfile = () => {
    const vp = loadModule('src/services/market/volumeProfileCore');
    // Three prices, 100, 104 and 108, three candles each. The middle one has twice the volume, so the POC is there.
    const shelf = (time, price, v, tb) => candle(time, price, price, price, price, v, tb);
    const shelfCandles = [
        shelf(0, 100, 10, 6), shelf(60_000, 100, 10, 6), shelf(120_000, 100, 10, 6),
        shelf(180_000, 104, 20, 15), shelf(240_000, 104, 20, 15), shelf(300_000, 104, 20, 15),
        shelf(360_000, 108, 10, 3), shelf(420_000, 108, 10, 3), shelf(480_000, 108, 10, 3),
    ];
    const profile = vp.buildVolumeProfile(shelfCandles, { bins: 8 });
    ok('profile: the heaviest shelf is the POC',
        profile !== null && Math.abs(profile.poc - 104.5) < 0.51,
        profile && JSON.stringify({ poc: profile.poc }));
    ok('profile: the 70% value area contains the POC and spans 70% of volume',
        profile !== null && profile.valueAreaLow <= profile.poc && profile.valueAreaHigh >= profile.poc
        && profile.valueAreaLow >= 99.9 && profile.valueAreaHigh <= 108.1,
        profile && JSON.stringify({ va: [profile.valueAreaLow, profile.valueAreaHigh] }));
    // On a tie the value area grows upwards, so here it is 104 to 108, and "above" is tested beyond that.
    ok('profile: price position reads above/inside/below the value area',
        profile !== null
        && vp.pricePositionVsValue(profile, 109) === 'above_value'
        && vp.pricePositionVsValue(profile, 104.5) === 'inside_value'
        && vp.pricePositionVsValue(profile, 100.5) === 'below_value');
    ok('profile: the buy/sell split is measured only when every candle carries taker-buy',
        profile !== null && profile.buySellKnown === true
        && (() => {
            const noTb = [1, 2, 3, 4, 5].map(i => candle(i * 60_000, 100, 110, 90, 105, 10));
            return vp.buildVolumeProfile(noTb, { bins: 8 })?.buySellKnown === false;
        })());
    ok('profile: a degenerate single-price window returns null, never a zero POC',
        vp.buildVolumeProfile([shelf(0, 100, 10), shelf(60_000, 100, 10)], { bins: 8 }) === null);
    ok('profile: fewer than 5 candles returns null', vp.buildVolumeProfile(shelfCandles.slice(0, 2), { bins: 8 }) === null);

    // A POC is naked until one candle trades through it.
    const pocSessions = [
        { label: 's1', startMs: 0, endMs: 100_000, poc: 104, pocShare: 0.5 },
        { label: 's2', startMs: 100_000, endMs: 200_000, poc: 96, pocShare: 0.5 },
    ];
    const afterCandles = [candle(300_000, 110, 112, 105, 111, 5)]; // never touches 104 or 96
    const nakedNow = vp.nakedPocs(pocSessions, afterCandles, 400_000);
    ok('naked: POCs untouched after their session stay naked',
        nakedNow.length === 2 && nakedNow.every(p => Math.abs(p.poc - (p.label === 's1' ? 104 : 96)) < 1e-9),
        JSON.stringify(nakedNow));
    const visited = vp.nakedPocs(pocSessions, [candle(150_000, 105, 106, 103, 104.5, 5)], 400_000);
    ok('naked: one wick through a POC visits it — the level drops out',
        visited.length === 1 && visited[0].label === 's2', JSON.stringify(visited));
    ok('naked: a window not yet finished is not scanned (no partial-session POC)',
        vp.nakedPocs([{ label: 'live', startMs: 0, endMs: 500_000, poc: 104, pocShare: 0.5 }], [], 400_000).length === 0);
};

// VWAP of two candles, by hand.
const checkVwap = () => {
    const vw = loadModule('src/services/market/vwapCore');
    // Prices 100 and 110 with a volume of 10 each: 105.
    const vwapCandles = [candle(0, 100, 100, 100, 100, 10), candle(60_000, 110, 110, 110, 110, 10)];
    const vwap = vw.computeVwap(vwapCandles);
    ok('vwap: the volume-weighted typical price is exact (105 over equal volume)',
        vwap !== null && Math.abs(vwap.vwap - 105) < 1e-9, vwap && String(vwap.vwap));
    ok('vwap: bands are vwap ± k·σ with σ = |110−105| under two-point mass',
        vwap !== null && Math.abs(vwap.bands.oneUpper - (105 + 5)) < 1e-9 && Math.abs(vwap.bands.oneLower - 100) < 1e-9);
    const pos = vw.vwapPosition(vwap, vwapCandles, 106);
    ok('vwap: close above VWAP reads participants in profit, and says it is an estimate',
        pos !== null && pos.verdict === 'participants_in_profit' && pos.estimate === true && pos.barsSinceCross === 1,
        pos && String(pos.barsSinceCross));
    const belowPos = vw.vwapPosition(vwap, vwapCandles, 104);
    ok('vwap: close below VWAP reads participants underwater',
        belowPos !== null && belowPos.verdict === 'participants_underwater' && belowPos.barsSinceCross === 0);
    ok('vwap: zero total volume returns null, never a NaN VWAP',
        vw.computeVwap([candle(0, 100, 100, 100, 100, 0), candle(60_000, 110, 110, 110, 110, 0)]) === null);
    ok('vwap: a swing_high anchor slices FROM the extreme bar forward',
        (() => {
            const cs = [candle(0, 90, 90, 90, 90, 5), candle(60_000, 120, 120, 120, 120, 5), candle(120_000, 100, 100, 100, 100, 5)];
            const slice = vw.anchoredSlice(cs, 'swing_high');
            return slice !== null && slice.length === 2 && slice[0].time === 60_000;
        })());
};

// The delta is 2 × buys − volume. Without the buys it is unknown, not zero.
const checkOrderFlow = () => {
    const of = loadModule('src/services/market/orderFlowCore');
    ok('orderflow: delta = 2 × takerBuy − volume (hand: 2·60 − 100 = +20)',
        of.candleDelta(candle(0, 100, 105, 95, 104, 100, 60)) === 20);
    ok('orderflow: a candle without taker-buy volume yields NO delta — never 0',
        of.candleDelta(candle(0, 100, 105, 95, 104, 100)) === null);
    ok('orderflow: a series with ANY missing field is unavailable',
        of.deltaSeries([candle(0, 100, 105, 95, 104, 100, 60), candle(60_000, 104, 106, 100, 101, 100)]) === null);
    const fullSeries = of.deltaSeries([
        candle(0, 100, 105, 95, 104, 100, 60), // +20
        candle(60_000, 104, 106, 100, 101, 100, 40), // −20
    ]);
    ok('orderflow: CVD sums the deltas and the buy/sell split closes',
        fullSeries !== null && fullSeries.cvd === 0
        && fullSeries.buyVolume === 100 && fullSeries.sellVolume === 100
        && fullSeries.cvdSeries.length === 2);
    // The second half makes a higher high while more is sold.
    const divUp = [
        candle(0, 100, 101, 99, 100, 100, 30),
        candle(60_000, 100, 100.5, 99, 100, 100, 30),
        candle(120_000, 100, 102, 100, 101.8, 100, 20), // higher high…
        candle(180_000, 101.8, 102.2, 101, 102, 100, 20), // …with net sell delta
    ];
    const divSeries = of.deltaSeries(divUp);
    ok('orderflow: higher highs on negative net delta reads a bearish divergence',
        divSeries !== null && of.cvdDivergence(divUp, divSeries, 4) === 'bearish',
        divSeries && String(of.cvdDivergence(divUp, divSeries, 4)));
};

// Volume against the same hour of other days, and the candle's size in ATR.
const checkEffort = () => {
    const er = loadModule('src/services/market/effortResultCore');
    // Seven days with 100 in this hour, then 300: three times the usual, and a candle of 2 ATR.
    const erHistory = [];
    for (let d = 0; d < 7; d++) {
        for (let h = 0; h < 24; h++) {
            const t = Date.UTC(2026, 10, 1 + d, h);
            erHistory.push(candle(t, 100, 100.5, 99.5, 100, h === 1 ? 100 : 50, 25));
        }
    }
    erHistory.push(candle(Date.UTC(2026, 10, 8, 1), 100, 102.5, 99.5, 102.4, 300, 150));
    const erRead = er.effortVsResult(erHistory, 1);
    ok('effort: a 3× same-hour volume bar with a 1.5+ ATR close at the extreme reads climax',
        erRead !== null && erRead.bars[erRead.bars.length - 1].read === 'climax'
        && erRead.bars[erRead.bars.length - 1].rvol >= 2.9,
        erRead && JSON.stringify(erRead.bars[erRead.bars.length - 1]));
    ok('effort: thresholds are DECLARED in the read, not hidden constants',
        erRead !== null && erRead.thresholds.rvolClimax === 3 && erRead.thresholds.spreadNoResultAtr === 0.3);
    ok('effort: without an ATR the read is refused, not guessed',
        er.effortVsResult(erHistory, 0) === null);
};

// The first hour of the day, and how the day compares with others.
const checkAuction = () => {
    const ac = loadModule('src/services/market/auctionCore');
    const DAY = 86_400_000;
    const day0 = Date.UTC(2026, 10, 5, 0);
    const fiveMin = (t, o, h, l, c, v = 10) => candle(t, o, h, l, c, v, v / 2);
    const todayBars = [];
    // A narrow first hour, a break above it that closes back inside, and a day that trends.
    for (let i = 0; i < 12; i++) todayBars.push(fiveMin(day0 + i * 300_000, 100, 100.5, 99.5, 100));
    for (let i = 12; i < 60; i++) todayBars.push(fiveMin(day0 + i * 300_000, 100, 100.2, 99.8, 100));
    for (let i = 60; i < 72; i++) todayBars.push(fiveMin(day0 + i * 300_000, 100, 104, 100, 103.5)); // push above IB
    for (let i = 72; i < 120; i++) todayBars.push(fiveMin(day0 + i * 300_000, 103.5, 103.6, 99.4, 99.6)); // close back inside
    const priorBars = [];
    for (let d = 1; d <= 10; d++) {
        for (let i = 0; i < 288; i++) {
            priorBars.push(fiveMin(day0 - d * DAY + i * 300_000, 200, 200.5, 199.5, 200));
        }
    }
    const ib = ac.initialBalance(todayBars, priorBars, 1, day0 + 10 * 3_600_000);
    ok('auction: the IB is the 00:00–01:00 UTC range (100–100.5 by construction)',
        ib !== null && Math.abs(ib.high - 100.5) < 1e-9 && Math.abs(ib.low - 99.5) < 1e-9
        && Math.abs(ib.widthAtr - 1) < 1e-9, ib && JSON.stringify(ib));
    ok('auction: the IB-width percentile uses ≥5 prior days when they exist',
        ib !== null && ib.priorDaysUsed === 10 && ib.widthPercentile !== null);
    const ot = ac.openType(todayBars, { high: 110, low: 90 }, 1, day0 + 10 * 3_600_000);
    ok('auction: an open revisited after a push reads balanced, not drive',
        ot !== null && ot.type === 'balanced', ot && JSON.stringify(ot));
    const failedExt = ac.failedIbExtension(todayBars, ib, 1, day0 + 10 * 3_600_000);
    ok('auction: beyond the IB high then a close back inside is a FAILED extension',
        failedExt.failed === true && failedExt.side === 'above_ib_high' && failedExt.maxExtensionAtr > 2,
        JSON.stringify(failedExt));
    ok('auction: no candle in the day yet → the IB is null, never zeros',
        ac.initialBalance([fiveMin(day0 + 2 * 3_600_000, 100, 101, 99, 100)], priorBars, 1, day0 + 2 * 3_600_000) === null);
};

// Highs and lows of earlier periods, with their distance in ATR and their touches.
const checkLevels = () => {
    const lv = loadModule('src/services/market/levelsCore');
    const levelCandles = [
        candle(Date.UTC(2026, 10, 4, 5), 50, 55, 49, 52, 5),   // prev day: H 55, L 49
        candle(Date.UTC(2026, 10, 4, 15), 52, 60, 50, 58, 5),  // prev day high actually 60
        candle(Date.UTC(2026, 11, 2, 5), 58, 59, 57, 58, 5),   // current week
        candle(Date.UTC(2026, 10, 5, 12), 58, 58.5, 57.5, 58, 5), // now
    ];
    const rows = lv.priorPeriodLevels(
        [{ range: { startMs: Date.UTC(2026, 10, 4), endMs: Date.UTC(2026, 10, 5), label: 'prev_day' }, candles: levelCandles.slice(0, 2) }],
        58, 1, 0.2, levelCandles,
    );
    ok('levels: prev-day high/low computed from the period candles with ATR distances',
        rows.length === 2
        && rows.find(r => r.label === 'prev_day_high')?.price === 60
        && rows.find(r => r.label === 'prev_day_low')?.price === 49
        && rows.find(r => r.label === 'prev_day_high')?.distanceAtr === 2
        && rows.find(r => r.label === 'prev_day_high')?.side === 'above',
        JSON.stringify(rows));
    const touchPool = [candle(0, 100, 100.3, 99.7, 100, 5), candle(60_000, 100, 100.1, 99.6, 100, 5), candle(120_000, 100, 100.2, 99.9, 100, 5)];
    ok('levels: touch counts count ranges within the tolerance',
        (() => {
            const rr = lv.priorPeriodLevels(
                [{ range: { startMs: 0, endMs: 1, label: 'prev_day' }, candles: [candle(0, 99, 100.1, 99.9, 100, 5)] }],
                100, 1, 0.2, touchPool,
            );
            return rr.find(r => r.label === 'prev_day_low')?.touches === 3;
        })());
    ok('levels: round numbers adapt to the magnitude (BTC-scale → 1000s)',
        (() => {
            const rr = lv.roundNumberRows(104_250, 500, 50, [], 2);
            const prices = rr.map(r => r.price);
            return prices.includes(105_000) && prices.includes(103_000)
                && prices.every(p => p % 1000 === 0);
        })(), JSON.stringify((lv.roundNumberRows(104_250, 500, 50, [], 2)).map(r => r.price)));
    ok('levels: dedupe keeps the first row within tolerance',
        lv.dedupeLevels([
            { label: 'a', price: 100, distance: 0, distanceAtr: 0, touches: 0, side: 'above' },
            { label: 'b', price: 100.05, distance: 0, distanceAtr: 0, touches: 0, side: 'above' },
            { label: 'c', price: 102, distance: 0, distanceAtr: 0, touches: 0, side: 'above' },
        ], 0.2).map(r => r.label).join(',') === 'a,c');

    // When sessions share a high, the line must name all of them. Otherwise two sessions seem to be missing on the
    // chart.
    {
        const sc = loadModule('src/services/market/sessionConvention');
        const nowMs = Date.now();
        const today = sc.utcDayStart(nowMs);
        const mk15 = (time, high, low) => ({ time, open: 100, high, low, close: 100, volume: 1 });
        const same = [];
        for (let d = 1; d >= 0; d -= 1) {
            const dayStart = today - d * 86_400_000;
            for (let i = 0; i < 96; i += 1) same.push(mk15(dayStart + i * 900_000, 105, 95));
        }
        const merged = lv.sessionLevelRows(same, nowMs, 100, 1, 0.01);
        // Yesterday, because today some sessions may not have opened yet.
        const yHigh = merged.find(r => r.label.includes('high') && r.label.includes('yesterday'));
        ok('levels: one price printed by all three sessions yields ONE row naming all three',
            !!yHigh && yHigh.label.includes('Asia')
            && yHigh.label.includes('London') && yHigh.label.includes('New York'),
            yHigh && yHigh.label);
        ok('levels: the merged row keeps a single line (no duplicate price inside the tolerance)',
            merged.filter(r => Math.abs(r.price - 105) <= 0.01 && r.label.includes('yesterday')).length === 1,
            JSON.stringify(merged.map(r => r.label)));

        // A high of only one session must not carry another's name. London and New York overlap from 14:00 to 17:00, so
        // each high is placed where only its own session is open.
        const distinct = [];
        for (let d = 1; d >= 0; d -= 1) {
            const dayStart = today - d * 86_400_000;
            const windows = sc.sessionWindowsForDay(dayStart);
            const inWin = (lo, name) => windows.find(w => w.session === name).startMs <= lo
                && lo < windows.find(w => w.session === name).endMs;
            for (let i = 0; i < 96; i += 1) {
                const lo = dayStart + i * 900_000;
                const nyOnly = inWin(lo, 'new_york') && !inWin(lo, 'london');
                const ldnOnly = inWin(lo, 'london') && !inWin(lo, 'asian') && !inWin(lo, 'new_york');
                distinct.push(mk15(lo, nyOnly ? 120 : ldnOnly ? 110 : 105, 95));
            }
        }
        const split = lv.sessionLevelRows(distinct, nowMs, 100, 1, 0.01);
        const highOf = (name) => split.find(r => r.label.startsWith(name) && r.label.includes('high') && r.label.includes('yesterday'));
        ok('levels: a high only New York printed is labelled New York alone',
            !!highOf('New York') && highOf('New York').label === 'New York high (yesterday)',
            JSON.stringify(split.map(r => r.label)));
        ok('levels: a high only London printed is labelled London alone (no Asia borrow)',
            !!highOf('London') && highOf('London').label === 'London high (yesterday)',
            JSON.stringify(split.map(r => r.label)));
        ok('levels: a high only Asia printed is labelled Asia alone',
            !!highOf('Asia') && highOf('Asia').label === 'Asia high (yesterday)',
            JSON.stringify(split.map(r => r.label)));
        ok('levels: a LOW all three sessions printed still names all three',
            split.some(r => r.label === 'Asia · London · New York low (yesterday)'),
            JSON.stringify(split.map(r => r.label)));
        ok('levels: labels are human text, not the old machine identifiers',
            merged.every(r => !/_(high|low)\b/.test(r.label) && !r.label.includes('new_york')),
            JSON.stringify(merged.map(r => r.label)));
    }

    // The chips use their text as the key. On the daily chart the current timeframe is 1D, so that chip must not come
    // twice.
    {
        const regime = loadModule('src/services/trade/regime');
        const bars = [];
        for (let i = 0; i < 60; i += 1) {
            const c = 100 + i;
            bars.push({ time: i * 86_400_000, open: c - 1, high: c + 1, low: c - 2, close: c, volume: 10 });
        }
        const dayChips = regime.biasChips(bars, '1D', bars);
        const texts = dayChips.map(c => c.text);
        ok('regime: the daily chart emits each bias chip once (no duplicate key)',
            new Set(texts).size === texts.length, JSON.stringify(texts));
        ok('regime: a daily chart still reports the 1D bias and the VWAP position',
            texts.some(t => t.startsWith('1D ')) && texts.some(t => t.includes('VWAP')),
            JSON.stringify(texts));
        const h1Chips = regime.biasChips(bars, '1h', bars);
        ok('regime: a non-daily chart still reports BOTH the 1D and the current-bar bias',
            h1Chips.map(c => c.text).includes('1D Bullish')
            && h1Chips.map(c => c.text).includes('1h Bullish'),
            JSON.stringify(h1Chips.map(c => c.text)));
    }
};

module.exports = [
    checkSessions,
    checkVolumeProfile,
    checkVwap,
    checkOrderFlow,
    checkEffort,
    checkAuction,
    checkLevels,
];
