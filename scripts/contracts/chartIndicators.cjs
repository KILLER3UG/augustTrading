'use strict';
/** The indicators of the chart, and which are on. */

const fs = require('fs');
const path = require('path');
const { ok, ROOT, installStorage, readSource, loadModule } = require('./kit.cjs');

// The chart's indicators, compared with a known library.
const checkChartIndicators = () => {
    const ci = loadModule('src/services/trade/chartIndicators.ts');
    const ti = require(path.join(ROOT, 'node_modules', 'technicalindicators'));
    // Made-up candles, a wave on a slope, so that no two are the same.
    const closes = [];
    let p = 100;
    for (let i = 0; i < 90; i += 1) { p = +(p + Math.sin(i / 3) * 3 + (i % 7) * 0.2).toFixed(4); closes.push(p); }
    const highs = closes.map((c, i) => c + 1 + (i % 3));
    const lows = closes.map((c, i) => c - 1 - (i % 4));
    const near = (a, b, tol = 1e-6) => Number.isFinite(a) && Number.isFinite(b)
        && Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

    const libEma = ti.EMA.calculate({ values: closes, period: 20 });
    const myEma = ci.emaSeries(closes, 20);
    ok('chartIndicators: EMA20 is null until bar 19 and seeds with the SMA of the first 20',
        myEma[18] === null && near(myEma[19], closes.slice(0, 20).reduce((a, b) => a + b, 0) / 20));
    ok('chartIndicators: EMA20 matches technicalindicators bar for bar',
        libEma.length === myEma.filter(v => v !== null).length
        && libEma.every((v, k) => near(myEma[k + 19], v)));

    // The screener, the setups and the regime use this module and have no average of their own.
    const refEma = (vals, n) => {
        if (vals.length < n) return [];
        const k = 2 / (n + 1);
        let e = vals.slice(0, n).reduce((s, x) => s + x, 0) / n;
        const out = [e];
        for (let i = n; i < vals.length; i += 1) { e = vals[i] * k + e * (1 - k); out.push(e); }
        return out;
    };
    const pb = loadModule('src/services/market/playbooksCore.ts');
    const pbEma = pb.emaSeries(closes, 20);
    const ref20 = refEma(closes, 20);
    ok('O-150: playbooksCore.emaSeries is the chart EMA, value for value with the copy it replaced',
        pbEma.length === ref20.length && ref20.every((v, k) => near(pbEma[k], v)));
    ok('O-150: no hand-rolled EMA left in the screener, playbooks or vol-regime modules',
        ['src/services/trade/screener.ts', 'src/services/market/playbooksCore.ts', 'src/services/market/volRegimeCore.ts']
            .every(f => !/2 \/ \(period \+ 1\)/.test(readSource(f)) && /chartIndicators/.test(readSource(f))));

    const libSma = ti.SMA.calculate({ values: closes, period: 20 });
    const mySma = ci.smaSeries(closes, 20);
    ok('chartIndicators: SMA20 matches technicalindicators bar for bar',
        libSma.every((v, k) => near(mySma[k + 19], v)));

    const libRsi = ti.RSI.calculate({ values: closes, period: 14 });
    const myRsi = ci.rsiSeries(closes, 14);
    // The library rounds RSI to two decimals, so half of that is allowed. A different formula would differ by whole
    // points.
    const nearRounded = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 0.005 + 1e-9;
    ok('chartIndicators: RSI14 warms up at bar 14 and matches the library (which rounds to 2dp)',
        myRsi[13] === null && libRsi.every((v, k) => nearRounded(myRsi[k + 14], v)));

    const libAtr = ti.ATR.calculate({ high: highs, low: lows, close: closes, period: 14 });
    const myAtr = ci.atrSeries(highs, lows, closes, 14);
    ok('chartIndicators: ATR14 is Wilder (true range, alpha=1/14), warms up at bar 14, matches the library',
        myAtr[13] === null && libAtr.every((v, k) => near(myAtr[k + 14], v)));

    const libBb = ti.BollingerBands.calculate({ values: closes, period: 20, stdDev: 2 });
    const myBb = ci.bollingerSeries(closes, 20, 2);
    ok('chartIndicators: Bollinger(20,2) mid/upper/lower match the library',
        libBb.every((row, k) => near(myBb.mid[k + 19], row.middle)
            && near(myBb.upper[k + 19], row.upper) && near(myBb.lower[k + 19], row.lower)));

    const libMacd = ti.MACD.calculate({
        values: closes, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9,
        SimpleMAOscillator: false, SimpleMASignal: false,
    });
    const myMacd = ci.macdSeries(closes, 12, 26, 9);
    ok('chartIndicators: MACD(12,26,9) matches the library on macd, signal and histogram',
        libMacd.every((row, k) => near(myMacd.macd[k + 25], row.MACD)
            && (row.signal === undefined || row.signal === null
                ? myMacd.signal[k + 25] === null
                : near(myMacd.signal[k + 25], row.signal))
            && (row.histogram === undefined || row.histogram === null
                ? myMacd.histogram[k + 25] === null
                : near(myMacd.histogram[k + 25], row.histogram))));

    // Later candles must not change earlier values.
    const prefix = closes.slice(0, 60);
    const extended = prefix.concat([prefix[59] + 50, prefix[59] - 80]);
    const before = ci.rsiSeries(prefix, 14);
    const after = ci.rsiSeries(extended, 14);
    ok('chartIndicators: no lookahead — a value at bar i is unchanged by later bars',
        before.every((v, i) => v === after[i]));

    // Too little data gives nulls, never NaN, and no error.
    ok('chartIndicators: too few bars returns nulls, never NaN or a throw',
        ci.rsiSeries(closes.slice(0, 5), 14).every(v => v === null)
        && ci.emaSeries([], 20).length === 0
        && ci.bollingerSeries(closes, 0, 2).upper.every(v => v === null)
        && ci.macdSeries(closes.slice(0, 10), 12, 26, 9).macd.every(v => v === null));

    // The library has no TSI, so its limits and its first values are checked.
    const tsi = ci.tsiSeries(closes);
    ok('chartIndicators: TSI(25,13,13) warms up after long+short and stays bounded',
        tsi.tsi.slice(0, 36).every(v => v === null)
        && tsi.tsi.slice(37).every(v => v === null || (v >= -100 && v <= 100)));

    // The model must read the same numbers that the chart draws: `readChartStudies` is for the model, `chartIndicators`
    // for the chart.
    const sr = loadModule('src/services/trade/chartStudiesRead.ts');
    const klinesForRead = closes.map((c, i) => ({
        time: 1600000000 + i * 900, open: c, high: c + 1, low: c - 1, close: c, volume: 10,
    }));
    const studyRead = sr.readChartStudies(klinesForRead, 'BTCUSDT', '15m');
    const f2 = (x) => x.toFixed(2);
    // 90 candles are enough for EMA 20 and not for EMA 200, and the reading must say so.
    ok('studies: a window too short for EMA(200) reports it absent, and EMA(20) still matches',
        studyRead.ema.ema200 === '—'
        && studyRead.ema.ema20 === f2(myEma[myEma.length - 1]));
    // 260 candles are enough for all of them.
    const longCloses = [];
    let lp = 100;
    for (let i = 0; i < 260; i += 1) { lp = +(lp + Math.sin(i / 3) * 3 + (i % 7) * 0.2).toFixed(4); longCloses.push(lp); }
    const longKlines = longCloses.map((c, i) => ({
        time: 1600000000 + i * 900, open: c, high: c + 1, low: c - 1, close: c, volume: 10,
    }));
    const longRead = sr.readChartStudies(longKlines, 'BTCUSDT', '15m');
    const longEma20 = ci.emaSeries(longCloses, 20);
    const longEma200 = ci.emaSeries(longCloses, 200);
    const longRsi = ci.rsiSeries(longCloses, 14);
    const longBb = ci.bollingerSeries(longCloses, 20, 2);
    ok('studies: the model read equals the chart lines (EMA20/EMA200, BOLL mid, RSI14)',
        longRead.ema.ema20 === f2(longEma20[longEma20.length - 1])
        && longRead.ema.ema200 === f2(longEma200[longEma200.length - 1])
        && longRead.bollinger.mid === f2(longBb.mid[longBb.mid.length - 1])
        && longRead.rsi.rsi14 === f2(longRsi[longRsi.length - 1]));
    ok('studies: the model read names the session levels and the structure it reports',
        Array.isArray(studyRead.sessionLevels)
        && studyRead.structure !== null
        && ['uptrend', 'downtrend', 'range'].includes(studyRead.structure.trend));
    // Chart rows are in seconds, `Kline.time` is in milliseconds. Mixed up, the chart draws no session levels while the
    // tool still reports them. The candles are around now, because the two newest days are read.
    const nowMs = Date.now();
    const todayStartMs = Math.floor(nowMs / 86400000) * 86400000;
    const twoDayKlines = [];
    for (let d = 1; d >= 0; d -= 1) {
        const dayStart = todayStartMs - d * 86400000;
        for (let i = 0; i < 24; i += 1) {
            twoDayKlines.push({
                time: dayStart + i * 3600000,
                open: 100, high: 100 + (2 - d), low: 99 - (2 - d), close: 100, volume: 10,
            });
        }
    }
    const twoDayRead = sr.readChartStudies(twoDayKlines, 'BTCUSDT', '1h');
    ok('studies: a two-UTC-day window yields session levels (ms and seconds agree)',
        twoDayRead.sessionLevels.length > 0);

    // It starts again each UTC day, or at the anchor. A candle without volume gives null.
    const UTC_DAY_S = 86_400;
    const mkBar = (t, h, l, c, v) => ({ time: t, high: h, low: l, close: c, volume: v });
    const day1 = 1_700_000_000 - (1_700_000_000 % UTC_DAY_S);
    const vwapCandles = [
        mkBar(day1, 101, 99, 100, 2),            // typical 100 → vwap 100
        mkBar(day1 + 3600, 103, 101, 102, 2),    // cum (100·2 + 102·2)/4 = 101
        mkBar(day1 + 7200, 104, 100, 102, 0),    // zero volume → null, cum kept
        mkBar(day1 + UTC_DAY_S, 105, 101, 103, 2), // next UTC day → resets → 103
    ];
    const sv = ci.vwapSeries(vwapCandles, null);
    ok('chartIndicators: session VWAP accumulates the typical price and resets at the UTC day',
        sv[0] === 100 && sv[1] === 101 && sv[2] === null && sv[3] === 103,
        JSON.stringify(sv));
    const av = ci.vwapSeries(vwapCandles, day1 + 3600);
    ok('chartIndicators: anchored VWAP is null before the anchor and starts the accumulation there',
        av[0] === null && av[1] === 102 && av[3] === 102.5,
        JSON.stringify(av));
    // The other readers use this module too. Those that don't are listed in the audit, which must stay complete.
    for (const f of ['src/services/trade/setupScan.ts', 'src/services/trade/regime.ts', 'src/services/market/structure/candles.ts']) {
        const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
        ok(`indicators: ${path.basename(f)} imports chartIndicators (no private series)`,
            /from '.*chartIndicators'/.test(src));
    }
};

// Which indicators are on, saved for each user.
const checkIndicatorSettings = () => {
    const cs = loadModule('src/services/trade/chartIndicatorSettings.ts');
    installStorage();
    const d = cs.DEFAULT_CHART_INDICATOR_SETTINGS.visible;
    // The chart starts with only price and volume.
    ok('chartIndicators: the default set is the clean chart — volume only, everything else off',
        d.volume
        && !d.ema20 && !d.ema200 && !d.boll && !d.rsi && !d.macd
        && !d.tsi && !d.vwap && !d.volumeProfile && !d.sessionLevels && !d.swings && !d.cvd && !d.funding);
    ok('chartIndicators: a fresh user reads the default set',
        cs.readChartIndicatorSettings('new-user').visible.volume === true
        && cs.readChartIndicatorSettings('new-user').visible.boll === false);
    cs.writeChartIndicatorSettings('u1', { visible: { ...d, boll: true } });
    ok('chartIndicators: a write round-trips per user and does not leak across users',
        cs.readChartIndicatorSettings('u1').visible.boll === true
        && cs.readChartIndicatorSettings('u2').visible.boll === false);
    ok('chartIndicators: a malformed blob falls back to the default, not a half-initialised chart',
        (localStorage.setItem('chart_indicators_v1_bad', '{"visible":{"boll":"yes","ema20":true}}'),
         // "boll" has a wrong value and falls back to off. "ema20" is a real choice and stays.
         cs.readChartIndicatorSettings('bad').visible.boll === false
         && cs.readChartIndicatorSettings('bad').visible.ema20 === true));
    // Every indicator in the menu must also be drawn and removed again. An entry alone proves nothing.
    const reg = loadModule('src/services/trade/chartIndicatorRegistry.ts');
    const specs = reg.CHART_INDICATOR_REGISTRY;
    ok('chartIndicators: every indicator id has a registry spec (delivery is exhaustive)',
        cs.CHART_INDICATOR_IDS.every(id => specs[id] && typeof specs[id].delivery === 'string'));
    ok('chartIndicators: the menu offers only studies with a real draw path',
        reg.offerableIndicatorIds.every(id => specs[id].delivery !== 'unimplemented')
        && reg.offerableIndicatorIds.length > 0);
    ok('chartIndicators: a declared-but-undrawn study is NOT offered (funding has no branch)',
        !reg.offerableIndicatorIds.includes('funding')
        && specs.funding.delivery === 'unimplemented');
    ok('chartIndicators: every series study names its legend keys, so a drawn line is always described',
        reg.seriesIndicatorIds.every(id => specs[id].legendKeys.length > 0));
    ok('chartIndicators: overlay studies are exactly the ones with no legend keys',
        reg.overlayIndicatorIds.every(id => specs[id].legendKeys.length === 0));
    ok('chartIndicators: the two delivery sets partition the offerable ids',
        reg.offerableIndicatorIds.length === reg.seriesIndicatorIds.length + reg.overlayIndicatorIds.length);
    ok('chartIndicators: every id is either series, overlay, or unimplemented',
        cs.CHART_INDICATOR_IDS.every(id => ['main-series', 'sub-series', 'overlay', 'unimplemented'].includes(specs[id].delivery)));
};

module.exports = [checkChartIndicators, checkIndicatorSettings];
