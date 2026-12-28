'use strict';
/** The desk reads the indicators of the chart. */

const { ok, readSource, readTaLibrary, readTechnicalReads, loadModule } = require('./kit.cjs');

// Everything the desk reads comes from the chart's indicators. Each part is compared with a copy of what it used
// before: the same, or with a difference that is explained here. The old copy may not come back.
const checkSharedIndicators = () => {
    const ci = loadModule('src/services/trade/chartIndicators.ts');
    const near = (a, b, tol = 1e-9) => Number.isFinite(a) && Number.isFinite(b)
        && Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
    // Two days of hourly candles, in milliseconds, one of them without volume.
    const DAY = 86_400_000;
    const t0 = Math.floor(1_700_000_000_000 / DAY) * DAY;
    const tape = [];
    let px = 97_000;
    for (let i = 0; i < 48; i += 1) {
        px = +(px + Math.sin(i / 2.7) * 180 + (i % 5) * 11).toFixed(2);
        tape.push({
            time: t0 + i * 3_600_000, open: px - 40, high: px + 120 + (i % 4) * 9, low: px - 130 - (i % 3) * 7,
            close: px, volume: i === 30 ? 0 : 50 + ((i * 37) % 23),
        });
    }

    // VWAP and its bands in `get_key_levels`: the last UTC day, weighted by volume.
    const oldVwap = (bars) => {
        let tpv = 0; let vol = 0;
        for (const k of bars) { const tp = (k.high + k.low + k.close) / 3; tpv += tp * k.volume; vol += k.volume; }
        const vwap = tpv / vol;
        let acc = 0;
        for (const k of bars) { const tp = (k.high + k.low + k.close) / 3; acc += k.volume * Math.pow(tp - vwap, 2); }
        return { vwap, sd: Math.sqrt(acc / vol) };
    };
    const roundPrice = (v) => {
        if (!Number.isFinite(v) || v === 0) return 0;
        const decimals = Math.min(12, Math.max(2, 4 - 1 - Math.floor(Math.log10(Math.abs(v)))));
        return Number(v.toFixed(decimals));
    };
    const ta = loadModule('src/services/analysis/TechnicalAnalysisService');
    const lastDay = tape.slice(24);
    const ref = oldVwap(lastDay);
    const got = ta.calculateVWAP(tape);
    ok('O-164: calculateVWAP reads chartIndicators.vwapWindowOf — vwap and ±1σ/±2σ bands value-identical to the copy it replaced',
        got.anchor === 'session'
        && got.vwap === roundPrice(ref.vwap)
        && got.upperBand1 === roundPrice(ref.vwap + ref.sd) && got.lowerBand2 === roundPrice(ref.vwap - 2 * ref.sd),
        JSON.stringify({ got, ref }));
    const win = ci.vwapWindowOf(lastDay);
    const series = ci.vwapSeries(lastDay.map(k => ({ ...k, time: k.time / 1000 })), null);
    ok('O-164: vwapWindowOf over one session equals the last value of the chart\'s session vwapSeries',
        win !== null && near(win.vwap, ci.lastOf(series)), JSON.stringify({ win, last: ci.lastOf(series) }));
    // The only difference: without any volume it is 0 with no bands, and `get_key_levels` leaves it out.
    const noVol = tape.slice(0, 5).map(k => ({ ...k, volume: 0 }));
    const flat = ta.calculateVWAP(noVol);
    ok('O-164: a window with no volume has no VWAP and no bands (was 0 ± an unweighted price deviation)',
        flat.vwap === 0 && flat.upperBand1 === 0 && flat.lowerBand2 === 0 && flat.bias === 'neutral',
        JSON.stringify(flat));
    ok('O-164: TechnicalAnalysisService keeps no private VWAP accumulator',
        !/cumulativeTPV|sumWeightedSqDiff/.test(readTechnicalReads()));

    // The VWAP tools. The deviation is computed in two passes, which keeps more digits at BTC prices, so only rounding
    // differs.
    const onePass = (bars) => {
        let pv = 0; let vol = 0; let pv2 = 0;
        for (const c of bars) {
            if (!(c.volume > 0)) continue;
            const t = (c.high + c.low + c.close) / 3;
            pv += t * c.volume; pv2 += t * t * c.volume; vol += c.volume;
        }
        const vwap = pv / vol;
        return { vwap, sd: Math.sqrt(Math.max(0, pv2 / vol - vwap * vwap)) };
    };
    const vw = loadModule('src/services/market/vwapCore');
    const cv = vw.computeVwap(tape);
    const cvRef = onePass(tape);
    ok('O-164: vwapCore.computeVwap reads vwapWindowOf — vwap bit-identical, sd within float rounding of the one-pass copy',
        cv !== null && cv.vwap === cvRef.vwap && Math.abs(cv.sd - cvRef.sd) < 1e-6 * cvRef.sd
        && cv.bands.twoUpper === cv.vwap + 2 * cv.sd && cv.totalVolume === tape.reduce((s, k) => s + k.volume, 0),
        JSON.stringify({ cv, cvRef }));
    ok('O-164: vwapCore keeps no private VWAP accumulator',
        !/pv2|const typical/.test(readSource('src/services/market/vwapCore.ts'))
        && /chartIndicators/.test(readSource('src/services/market/vwapCore.ts')));

    // The chart's Above/Below VWAP chip.
    const rg = loadModule('src/services/trade/regime.ts');
    const chip = rg.sessionVwap(lastDay);
    ok('O-164: regime.sessionVwap reads vwapWindowOf — identical to the copy it replaced, and to the chart line',
        chip === oldVwap(lastDay).vwap && near(chip, ci.lastOf(series)) && rg.sessionVwap([]) === null,
        JSON.stringify({ chip, ref: oldVwap(lastDay).vwap }));
    ok('O-164: regime keeps no private VWAP accumulator',
        !/den \+= k\.volume/.test(readSource('src/services/trade/regime.ts')));

    // ATR for the chart view and for projected prices. With 15 candles or fewer it is the mean of the true ranges. A
    // broken candle gives no ATR, instead of being skipped.
    const oldWilderOrMean = (bars, period = 14) => {
        if (bars.length < 2) return 0;
        const trs = bars.slice(1).map((c, i) => Math.max(c.high - c.low, Math.abs(c.high - bars[i].close), Math.abs(c.low - bars[i].close)));
        if (trs.length <= period) return trs.reduce((s, v) => s + v, 0) / trs.length;
        let atr = trs.slice(0, period).reduce((s, v) => s + v, 0) / period;
        for (let i = period; i < trs.length; i += 1) atr = (atr * (period - 1) + trs[i]) / period;
        return atr;
    };
    const geo = loadModule('src/services/trade/chartGeometry');
    const proj = loadModule('src/services/trade/priceProjection');
    const atrCases = [tape, tape.slice(0, 15), tape.slice(0, 9), tape.slice(0, 16)];
    ok('O-164: computeAtr14 and averageTrueRange read atrOrMeanTrueRangeOf — bit-identical to the copies they replaced (48, 16, 15 and 9 bars)',
        atrCases.every(bars => geo.computeAtr14(bars) === oldWilderOrMean(bars)
            && proj.averageTrueRange(bars) === oldWilderOrMean(bars)),
        JSON.stringify(atrCases.map(bars => [geo.computeAtr14(bars), proj.averageTrueRange(bars), oldWilderOrMean(bars)])));
    ok('O-164: on a long tape the helper IS the chart ATR (Wilder, chartIndicators.atrOf)',
        geo.computeAtr14(tape) === ci.atrOf(tape.map(k => k.high), tape.map(k => k.low), tape.map(k => k.close), 14));
    ok('O-164: no ATR from fewer than two bars, a flat tape, or a non-finite bar',
        geo.computeAtr14(tape.slice(0, 1)) === null && proj.averageTrueRange(tape.slice(0, 1)) === 0
        && geo.computeAtr14(Array.from({ length: 20 }, () => ({ high: 5, low: 5, close: 5 }))) === null
        && geo.computeAtr14(tape.map((k, i) => (i === 20 ? { ...k, high: NaN } : k))) === null);
    ok('O-164: the drawings and priceProjection keep no private true-range loop',
        ['src/services/trade/drawings/evaluate.ts', 'src/services/trade/priceProjection.ts']
            .every(f => !/Math\.abs\([a-z.]*high - prev/.test(readSource(f)) && /atrOrMeanTrueRangeOf/.test(readSource(f))));

    // The MACD that `detect_divergences` reads.
    const refEmaDense = (vals, n) => {
        if (vals.length < n) return [];
        const k = 2 / (n + 1);
        let e = 0; for (let i = 0; i < n; i += 1) e += vals[i]; e /= n;
        const out = [e];
        for (let i = n; i < vals.length; i += 1) { e = vals[i] * k + e * (1 - k); out.push(e); }
        return out;
    };
    const oldMacdHist = (cl, fast = 12, slow = 26, signal = 9) => {
        const out = new Array(cl.length).fill(null);
        if (cl.length < slow + signal) return out;
        const ef = refEmaDense(cl, fast); const es = refEmaDense(cl, slow);
        const line = []; const idx = [];
        for (let m = 0; m < es.length; m += 1) { const i = slow - 1 + m; line.push(ef[i - (fast - 1)] - es[m]); idx.push(i); }
        const sig = refEmaDense(line, signal);
        for (let s = 0; s < sig.length; s += 1) out[idx[signal - 1 + s]] = line[signal - 1 + s] - sig[s];
        return out;
    };
    const dv = loadModule('src/services/market/divergenceCore');
    const dvCloses = tape.map(k => k.close);
    ok('O-164: divergenceCore.macdHistogramSeries reads macdSeries — bit-identical to the copy it replaced, null below slow+signal',
        JSON.stringify(dv.macdHistogramSeries(dvCloses)) === JSON.stringify(oldMacdHist(dvCloses))
        && dv.macdHistogramSeries(dvCloses.slice(0, 34)).every(v => v === null)
        && dv.macdHistogramSeries(dvCloses)[34] !== null);
    ok('O-164: divergenceCore composes no private MACD',
        !/macdIndices|emaFast/.test(readSource('src/services/market/divergenceCore.ts')));

    // The width of the bands in `get_regime`. Only rounding differs.
    const oldBbw = (cl, period = 20) => {
        const out = [];
        for (let i = period; i <= cl.length; i += 1) {
            const w = cl.slice(i - period, i);
            const m = w.reduce((s, x) => s + x, 0) / period;
            const sd = Math.sqrt(w.reduce((s, x) => s + (x - m) * (x - m), 0) / period);
            if (m > 0) out.push((4 * sd) / m);
        }
        return out;
    };
    const rc = loadModule('src/services/market/regimeCore');
    const bbwNew = rc.bbwSeries(tape);
    const bbwOld = oldBbw(tape.map(k => k.close));
    ok('O-164: regimeCore.bbwSeries reads bollingerSeries — same length, values within float rounding of the copy it replaced',
        bbwNew.length === bbwOld.length && bbwNew.length === 29 && bbwOld.every((v, i) => near(bbwNew[i], v, 1e-9)),
        JSON.stringify({ n: bbwNew.length, o: bbwOld.length }));
    ok('O-164: regimeCore keeps no private Bollinger window',
        !/Math\.sqrt\(win\.reduce/.test(readSource('src/services/market/regimeCore.ts')));

    // The simple average of 20 that every signal is compared with.
    const lane = loadModule('src/services/signals/baselineLane');
    const laneTape = [];
    let lpx = 100;
    for (let i = 0; i < 400; i += 1) {
        lpx = +(lpx * (1 + Math.sin(i / 9) * 0.004 + ((i * 13) % 7 - 3) * 0.0007)).toFixed(4);
        laneTape.push({ time: t0 + i * 300_000, open: lpx, high: lpx * 1.002, low: lpx * 0.998, close: lpx, volume: 10 });
    }
    const oldSmaEntries = (() => {
        const cl = laneTape.map(k => k.close); const out = []; let sum = 0;
        for (let i = 0; i < cl.length; i += 1) { sum += cl[i]; if (i >= 20) sum -= cl[i - 20]; out.push(i >= 19 ? sum / 20 : NaN); }
        return out;
    })();
    const laneSma = ci.nanSeries(ci.smaSeries(laneTape.map(k => k.close), 20));
    ok('O-164: baselineLane reads chartIndicators.smaSeries — bit-identical SMA20 to the copy it replaced',
        laneSma.every((v, i) => (Number.isNaN(v) ? Number.isNaN(oldSmaEntries[i]) : v === oldSmaEntries[i]))
        && Array.isArray(lane.momentumEntryIndices(laneTape)));
    ok('O-164: baselineLane keeps no private SMA loop',
        !/sum -= closes\[i - SMA_PERIOD\]/.test(readSource('src/services/signals/baselineLane.ts'))
        && /chartIndicators/.test(readSource('src/services/signals/baselineLane.ts')));

    // The squeeze flag in `get_regime` uses the bands the chart draws, with Wilder's ATR. That counts gaps between
    // candles, so a market with gaps can show a squeeze that candle heights alone would miss.
    const vrc = loadModule('src/services/market/volRegimeCore');
    const expectSqueeze = (bars) => {
        const cl = bars.map(k => k.close);
        const mid = ci.lastOf(ci.emaSeries(cl, 20));
        const bb = ci.bollingerSeries(cl, 20, 2);
        const atr = ci.atrOf(bars.map(k => k.high), bars.map(k => k.low), cl, 14);
        return ci.lastOf(bb.upper) < mid + 1.5 * atr && ci.lastOf(bb.lower) > mid - 1.5 * atr;
    };
    const windows = [];
    for (let end = 34; end <= tape.length; end += 1) windows.push(tape.slice(0, end));
    const mkSq = (i, c, h, l) => ({ time: i * 3_600_000, open: c, high: h, low: l, close: c, volume: 10 });
    const tight = Array.from({ length: 40 }, (_, i) => { const c = 100 + (i % 2) * 0.1; return mkSq(i, c, c + 0.2, c - 0.2); });
    const wide = Array.from({ length: 40 }, (_, i) => { const c = 100 + i * 5; return mkSq(i, c, c + 0.2, c - 0.2); });
    ok('O-164: bbKcSqueeze reads the chart\'s EMA20, Bollinger(20,2) and Wilder ATR14 over the whole window (recorded change from a 34-bar tail and a mean-range ATR)',
        windows.every(w => vrc.bbKcSqueeze(w) === expectSqueeze(w))
        && vrc.bbKcSqueeze(tight) === true && vrc.bbKcSqueeze(wide) === false
        && vrc.bbKcSqueeze(tape.slice(0, 33)) === false);
    ok('O-164: volRegimeCore keeps no private range-average "ATR"',
        !/atrOfBars/.test(readSource('src/services/market/volRegimeCore.ts')));
    // Two unused averages of the candle range may not come back.
    ok('O-164: the dead range-average ATR helpers are gone (scanHistorySetups/atrAt, meanCandleRange)',
        !/scanHistorySetups|atrAt/.test(readSource('src/services/trade/setupScan.ts'))
        && !/meanCandleRange/.test(readSource('src/services/market/regimeCore.ts')));

    // The "Vol:" label uses Wilder's ATR of closed candles. It counts gaps between candles, and too little history
    // reads as normal.
    const nc = loadModule('src/services/analysis/NumericChartService');
    // Every candle is 0.4% tall but 2.6% away from the last close, so volatility is high.
    const gappy = [];
    let g = 100;
    for (let i = 0; i < 40; i += 1) {
        g = g * (i % 2 ? 1.026 : 1 / 1.026);
        gappy.push({ time: t0 + i * 3_600_000, open: g, high: g * 1.002, low: g * 0.998, close: g, volume: 10 });
    }
    const volOf = (bars) => nc.generateNumericChartData(bars, '1h').state.volatility;
    const chartAtrPct = (bars) => {
        const done = bars.slice(0, -1);
        const atr = ci.atrOf(done.map(k => k.high), done.map(k => k.low), done.map(k => k.close), 14);
        return (atr / bars[bars.length - 1].close) * 100;
    };
    const oldAtrPct = (bars) => {
        const d = [...bars].sort((a, b) => b.time - a.time);
        return (d.slice(0, 14).reduce((s, k) => s + (k.high - k.low), 0) / 14 / d[0].close) * 100;
    };
    ok('O-164: the packet\'s Vol label reads the chart\'s Wilder ATR over completed bars (recorded change: was the mean high−low of the 14 newest bars)',
        oldAtrPct(gappy) < 0.5 && chartAtrPct(gappy) > 2 && volOf(gappy) === 'high'
        && volOf(tape) === (chartAtrPct(tape) > 2 ? 'high' : chartAtrPct(tape) < 0.5 ? 'low' : 'normal'),
        JSON.stringify({ old: oldAtrPct(gappy), now: chartAtrPct(gappy), vol: volOf(gappy) }));
    ok('O-164: NumericChartService keeps no private range-average ATR',
        !/slice\(0, 14\)\.reduce/.test(readSource('src/services/analysis/NumericChartService.ts')));

    // The simple average and the true range behind `get_indicators`.
    const tl = loadModule('src/services/analysis/taLibrary');
    const taCloses = tape.map(k => k.close);
    const oldSmaOf = (vals, p) => { const out = []; let sum = 0; for (let i = 0; i < vals.length; i += 1) { sum += vals[i]; if (i >= p) sum -= vals[i - p]; out.push(i >= p - 1 ? sum / p : NaN); } return out; };
    const oldTr = (bars) => bars.map((b, i) => (i === 0 ? b.high - b.low
        : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))));
    const sameNum = (a, b) => a.length === b.length && a.every((v, i) => (Number.isNaN(v) ? Number.isNaN(b[i]) : v === b[i]));
    ok('O-164: taLibrary.smaOf wraps chartIndicators.smaSeries — bit-identical to the copy it replaced',
        [5, 20, 47].every(p => sameNum(tl.smaOf(taCloses, p), oldSmaOf(taCloses, p))));
    ok('O-164: chartIndicators.trueRangeSeries is the true range taLibrary used — bit-identical, bar 0 = H−L',
        sameNum(ci.trueRangeSeries(tape.map(k => k.high), tape.map(k => k.low), taCloses), oldTr(tape))
        && ci.trueRangeSeries([], [], []).length === 0);
    ok('O-164: taLibrary keeps no private SMA or true-range loop',
        !/sum -= values\[i - period\]/.test(readTaLibrary())
        && !/const pc = bars\[i - 1\]\.close;\s*out\.push/.test(readTaLibrary()));

    // The standard deviation. Only rounding differs.
    const oldSd = (vals, p) => { const out = []; for (let i = p - 1; i < vals.length; i += 1) { const w = vals.slice(i - p + 1, i + 1); const m = w.reduce((a, b) => a + b, 0) / p; out.push(Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / p)); } return out; };
    const newSd = ci.denseSeries(ci.stdevSeries(taCloses, 20));
    const refSd = oldSd(taCloses, 20);
    const ttm = tl.ttmSqueeze(tape);
    const r4 = (x) => Math.round(x * 1e4) / 1e4;
    ok('O-164: stdevSeries is the deviation taLibrary used, within float rounding; the TTM squeeze BB reads it',
        newSd.length === refSd.length && refSd.every((v, i) => near(newSd[i], v, 1e-9))
        && ttm.bbUpper === r4(ci.lastOf(ci.smaSeries(taCloses, 20)) + 2 * ci.lastOf(ci.stdevSeries(taCloses, 20))));
    ok('O-164: taLibrary keeps no private rolling deviation',
        !/const win = values\.slice\(i - period \+ 1, i \+ 1\);/.test(readTaLibrary()));

    // ATR in SuperTrend, Chande Kroll and the TTM squeeze. It starts one candle later than a plain Wilder average, and
    // the difference fades: under 2% after 48 candles.
    const oldRmaAtr = (bars, p) => {
        const tr = oldTr(bars); let prev = null; const out = [];
        for (let i = 0; i < tr.length; i += 1) {
            if (i < p - 1) { out.push(NaN); continue; }
            prev = prev === null ? tr.slice(0, i + 1).reduce((a, b) => a + b, 0) / p : (prev * (p - 1) + tr[i]) / p;
            out.push(prev);
        }
        return out;
    };
    const chartAtr20 = ci.atrOf(tape.map(k => k.high), tape.map(k => k.low), taCloses, 20);
    const oldAtr20 = oldRmaAtr(tape, 20).pop();
    const ttmNow = tl.ttmSqueeze(tape);
    ok('O-164: the TTM squeeze\'s Keltner reads the chart\'s Wilder ATR (recorded change from an rmaOf seeded with bar 0, < 2% here)',
        ttmNow.kcUpper === r4(ci.lastOf(ci.emaSeries(taCloses, 20)) + 1.5 * chartAtr20)
        && chartAtr20 !== oldAtr20 && Math.abs(chartAtr20 - oldAtr20) < 0.02 * oldAtr20,
        JSON.stringify({ chartAtr20, oldAtr20, ttmNow }));
    const flatTr = Array.from({ length: 40 }, (_, i) => ({ time: i * 3_600_000, open: 200 - i, high: 201 - i, low: 199 - i, close: 200 - i, volume: 5 }));
    const stFixture = JSON.parse(readSource('tests/fixtures/pinned/ta_library.json')).cases
        .find(c => c.name === 'supertrend-falling').expected;
    ok('O-164: on equal true ranges SuperTrend is unchanged — it still equals the saved supertrend-falling result',
        JSON.stringify(tl.superTrend(flatTr, 10, 3)) === JSON.stringify(stFixture),
        JSON.stringify({ now: tl.superTrend(flatTr, 10, 3), fixture: stFixture }));
    ok('O-164: taLibrary keeps no private Wilder smoothing (rmaOf is gone)',
        !/rmaOf/.test(readTaLibrary()));

    // RSI inside Connors RSI and the Relative Volatility Index. Each new gain must be weighted as Wilder does; added
    // whole, it makes the first steps up to three times too large.
    const oldRsiOf = (vals, p) => {
        const out = [NaN]; let gain = 0; let loss = 0;
        for (let i = 1; i < vals.length; i += 1) {
            const d = vals[i] - vals[i - 1]; const gg = d > 0 ? d : 0; const ll = d < 0 ? -d : 0;
            if (i <= p) { gain += gg; loss += ll; out.push(NaN); continue; }
            if (i === p + 1) { gain = gain / p + gg; loss = loss / p + ll; } else { gain = (gain * (p - 1) + gg) / p; loss = (loss * (p - 1) + ll) / p; }
            out.push(loss === 0 ? 100 : 100 - 100 / (1 + gain / loss));
        }
        return out;
    };
    const zig = [100, 103, 101, 104, 99, 102, 98, 103, 100, 101];
    const rsiNow = ci.rsiSeries(zig, 3);
    const rsiOld = oldRsiOf(zig, 3);
    ok('O-164: taLibrary\'s RSI is the chart\'s Wilder RSI (recorded fix: the old first smoothing step added the gain unweighted)',
        /nanSeries\(rsiSeries\(values, period\)\)/.test(readTaLibrary())
        && rsiNow[3] !== null && Number.isNaN(rsiOld[3])
        && Math.abs(rsiNow[4] - rsiOld[4]) > 1,
        JSON.stringify({ now: rsiNow, old: rsiOld }));
    ok('O-164: taLibrary keeps no private RSI loop',
        !/if \(i === period \+ 1\)/.test(readTaLibrary()));

    // The MACD line of the Schaff Trend Cycle.
    const lastOrNaN = (a) => (a.length ? a[a.length - 1] : 0);
    const newLine = ci.nanSeries(ci.macdSeries(taCloses, 23, 26, 9).macd);
    const oldLine26 = taCloses.map((_, i) => lastOrNaN(tl.emaOf(taCloses.slice(0, i + 1), 23)) - lastOrNaN(tl.emaOf(taCloses.slice(0, i + 1), 26)));
    const stcFixture = JSON.parse(readSource('tests/fixtures/pinned/ta_library.json')).cases
        .find(c => c.name === 'stc-is-a-real-oscillator').expected;
    const wave = Array.from({ length: 120 }, (_, i) => { const c = 100 + i + Math.sin(i / 3) * 2; return { time: i * 3_600_000, open: c - 0.5, high: c + 1, low: c - 1, close: c, volume: 10 }; });
    ok('O-164: Schaff\'s MACD line is the chart\'s macdSeries — bit-identical to the prefix-EMA copy; the STC still equals its saved result',
        sameNum(newLine, oldLine26)
        && tl.schaffTrendCycle(wave) === stcFixture,
        JSON.stringify({ stc: tl.schaffTrendCycle(wave), stcFixture }));
    ok('O-164: no prefix-EMA MACD left in taLibrary',
        !/emaOf\(v\.slice\(0, i \+ 1\)/.test(readTaLibrary()));
};

module.exports = [checkSharedIndicators];
