'use strict';
/** Regime, trade maths, swings, gaps, zones and ranges, on candles made by hand. */

const { ok, loadModule, candle } = require('./kit.cjs');

// A clear trend, a flat market, and both volatility ranks moving together.
const checkRegime = () => {
    const rg = loadModule('src/services/market/regimeCore');
    const trendBars = [];
    for (let i = 0; i < 160; i++) {
        const c = 100 + i * 0.5; // relentless up-drift
        trendBars.push(candle(i * 3_600_000, c - 0.4, c + 0.5, c - 0.5, c, 10));
    }
    const trendRead = rg.regimeRead(trendBars);
    ok('regime: a monotonic up-drift classifies trend with efficiency near 1',
        trendRead !== null && trendRead.direction === 'trend' && trendRead.efficiency > 0.9
        && trendRead.dwell > 50,
        trendRead && JSON.stringify({ d: trendRead.direction, e: trendRead.efficiency, dwell: trendRead.dwell }));
    const flatBars = [];
    for (let i = 0; i < 160; i++) {
        const wobble = (i % 2 === 0 ? 0.3 : -0.3);
        flatBars.push(candle(i * 3_600_000, 100, 100.4, 99.6, 100 + wobble, 10));
    }
    const flatRead = rg.regimeRead(flatBars);
    ok('regime: a mean-reverting flat tape classifies range',
        flatRead !== null && flatRead.direction === 'range',
        flatRead && JSON.stringify({ d: flatRead.direction, adx: flatRead.directionStrength }));
    ok('regime: the volatility axis is separate and the regime_id is stable/taggable',
        trendRead !== null && flatRead !== null
        && typeof trendRead.regimeId === 'string' && trendRead.regimeId.startsWith('trend:')
        && flatRead.regimeId.startsWith('range:')
        && trendRead.regimeId !== flatRead.regimeId);
    ok('regime: fewer than 80 bars returns null — no percentile on a thin window',
        rg.regimeRead(trendBars.slice(0, 60)) === null);
    ok('regime: the ATR series is Wilder-smoothed and matches a hand value',
        (() => {
            const cs = [
                candle(0, 10, 11, 9, 10, 5),
                candle(60_000, 10, 12, 10, 11, 5), // TR 2 (H−prevC = 2)
                candle(120_000, 11, 12, 11, 12, 5), // TR 1
                candle(180_000, 12, 13, 11, 13, 5), // TR 2
            ];
            const s = rg.atrSeries(cs, 2);
            // The true ranges are 2, 1 and 2. It starts at 1.5, and the next is (1.5 × 1 + 2) / 2 = 1.75.
            return s.length === 2 && Math.abs(s[0] - 1.5) < 1e-9
                && Math.abs(s[1] - 1.75) < 1e-9;
        })());
};

// Trade maths, by hand.
const checkTradeMath = () => {
    const tm = loadModule('src/services/market/tradeMathCore');
    const tmCandles = [];
    for (let i = 0; i < 30; i++) tmCandles.push(candle(i * 60_000, 100, 100.5, 99.5, 100, 10));
    const tmRead = tm.computeTradeMath(
        { direction: 'Long', entry: 100, stopLoss: 99, takeProfits: [103, 110] },
        tmCandles,
    );
    ok('trade_math: gross R:R is nearest-target ÷ stop (3:1 by construction)',
        tmRead !== null && tmRead.gross.ratio === 3 && tmRead.gross.inverted === false);
    ok('trade_math: the cost line comes from utils/netRiskReward — 5bps taker sides on a 1% stop = 0.10R',
        tmRead !== null && Math.abs(tmRead.costs.costR - 0.1) < 1e-9
        && Math.abs(tmRead.costs.netRewardR - 2.9) < 1e-9
        && tmRead.costs.slippageModeled === false);
    ok('trade_math: break-even win rate = (1+c)/(1+r) with c=0.1, r=3 → 27.5%',
        tmRead !== null && Math.abs(tmRead.costs.breakEvenWinRatePct - 27.5) < 0.01,
        tmRead && String(tmRead.costs.breakEvenWinRatePct));
    const sized = tm.computeTradeMath(
        { direction: 'Long', entry: 100, stopLoss: 99, takeProfits: [103], equityUsd: 1000, riskPercent: 1, leverage: 10 },
        tmCandles,
    );
    ok('trade_math: $10 risk over a $1 stop = 0.01 qty, 1× notional needed',
        sized !== null && sized.sizing.available === true
        && Math.abs(sized.sizing.riskUsd - 10) < 1e-9
        && Math.abs((sized.sizing.qty ?? 0) - 10) < 1e-9
        && Math.abs((sized.sizing.notionalUsd ?? 0) - 1000) < 1e-9
        && Math.abs((sized.sizing.leverageNeeded ?? 0) - 1) < 1e-9,
        sized && JSON.stringify(sized.sizing));
    ok('trade_math: the liquidation estimate is the isolated model with maintenance margin, named',
        sized !== null && sized.liquidation !== null
        && Math.abs(sized.liquidation.price - 90.5) < 1e-9
        && sized.liquidation.estimate === true
        && sized.liquidation.model.includes('isolated'),
        sized && JSON.stringify(sized.liquidation));
    ok('trade_math: sizing without equity is unavailable with a reason, never a default',
        tmRead !== null && tmRead.sizing.available === false && typeof tmRead.sizing.reason === 'string');
    ok('trade_math: an inverted plan is marked, not repaired',
        (() => {
            const inv = tm.computeTradeMath(
                { direction: 'Long', entry: 100, stopLoss: 101, takeProfits: [99] },
                tmCandles,
            );
            return inv !== null && inv.gross.inverted === true;
        })());
    ok('trade_math: ATR distances are in the 30-bar window\'s units (stop = 1 × mean range)',
        tmRead !== null && tmRead.atr !== null && tmRead.atr > 0.9 && tmRead.atr < 1.1);
};

// No tool reads a candle that is still open.
const checkClosedCandles = () => {
    const adapter = loadModule('src/services/analysis/marketTools');
    const ASOF = 10 * 60_000;
    const raw = [
        candle(0, 1, 1, 1, 1, 1),             // 5m bar 0: closed at 5:00 ✓
        candle(300_000, 1, 1, 1, 1, 1),       // 5m bar 1: closed at 10:00 ✓
        candle(600_000, 1, 1, 1, 1, 1),       // 5m bar 2: closes at 15:00 — FORMING at asof
    ];
    const gated = adapter.closedCandles(raw, '5m', ASOF);
    ok('as-of: a bar that has not CLOSED by asof is excluded — the forming bar never lies',
        gated.length === 2 && gated.every(c => c.time + 300_000 <= ASOF),
        JSON.stringify(gated.map(c => c.time)));
    ok('as-of: unknown intervals fall back to open-time filtering',
        adapter.closedCandles(raw, '7m', ASOF + 1).length === 3);
};

// A zigzag by hand: highs of 10, 11 and 12, lows of 8 and 9. The last candle closes above 12, which breaks the
// structure, and leaves the swings as they are.
const checkSwingsAndFibonacci = () => {
    const ss = loadModule('src/services/market/swingStructureCore');
    const zig = [];
    const zigHighs = { 0: 8, 1: 8.5, 2: 10, 3: 8.2, 4: 8.6, 5: 9, 6: 11, 7: 9.2, 8: 9.4, 9: 9.6, 10: 12, 11: 9.8, 12: 9.9, 13: 12.3 };
    const zigLows = { 0: 7.5, 1: 7.8, 2: 9, 3: 8.2, 4: 8, 5: 8.7, 6: 9.5, 7: 9.15, 8: 9, 9: 9.1, 10: 9.3, 11: 9.5, 12: 9.4, 13: 9.6 };
    for (let i = 0; i <= 13; i++) {
        const h = zigHighs[i];
        const l = zigLows[i];
        const c = i === 13 ? 12.5 : (h + l) / 2; // the last bar CLOSES above the 12 high → BOS
        zig.push(candle(i * 60_000, (h + l) / 2, h, l, c, 5));
    }
    const structure = ss.readStructure(zig, 2);
    ok('structure: the pivot sequence reads HH/HH on highs and HL on lows, trend uptrend',
        structure !== null && structure.trend === 'uptrend'
        && structure.labels.filter(l => l.swing.kind === 'high').map(l => l.tag).join(',') === 'HH,HH'
        && structure.labels.filter(l => l.swing.kind === 'low').map(l => l.tag).join(',') === 'HL',
        structure && JSON.stringify(structure.labels));
    ok('structure: the close above the last swing high is a bullish BOS at the measured level',
        structure !== null && structure.lastBreak !== null
        && structure.lastBreak.kind === 'BOS' && structure.lastBreak.direction === 'bullish'
        && Math.abs(structure.lastBreak.level - 12) < 1e-9,
        structure && JSON.stringify(structure.lastBreak));
    // The last leg goes down from 12 to 9, so its 0.618 level is 9 + 3 × 0.618 = 10.854. The high at 11 is within 0.25
    // ATR of it.
    const fib = ss.activeSwingFib(zig, 1);
    const fib618 = fib?.levels.find(l => l.ratio === '0.618');
    ok('structure: the active-swing fib prices the 0.618 at the hand value with counted confluence',
        fib !== null && fib.direction === 'bearish' && fib618 !== undefined
        && Math.abs(fib618.price - 10.854) < 1e-9 && fib618.confluence === 1,
        fib && JSON.stringify(fib618));

    // Fibonacci levels are the same everywhere they are drawn or read.
    const geo = loadModule('src/services/trade/chartGeometry');
    const ta = loadModule('src/services/analysis/TechnicalAnalysisService');
    const fibCandles = [];
    for (let i = 0; i < 12; i++) fibCandles.push(candle(i * 3_600_000, 100 + i, 101 + i, 99 + i, 100.5 + i, 10));
    const fibEval = (p1, p2) => geo.evaluateDrawingAtNow({
        id: 'fib-pin', shortId: '#D1', kind: 'fib', origin: 'agent', createdAt: 0, version: 1,
        color: '#4d9fff', createdOnTf: '1h', points: [{ t: 0, p: p1 }, { t: 11 * 3_600_000, p: p2 }],
    }, {
        symbol: 'BTCUSDT', activeTf: '1h', candles: fibCandles, markPrice: (p1 + p2) / 2,
        priceScaleMode: 'normal', atr14: 2, tickSize: 0, nowMs: 13 * 3_600_000,
    });
    const fibPrices = (p1, p2) => Object.fromEntries((fibEval(p1, p2).fibLevels ?? []).map(f => [f.ratio, f.price]));
    const upFib = fibPrices(100, 200);
    ok('fib: the drawing tool prices an up-swing 100→200 at the STANDARD ratios (0.382=161.8, 0.618=138.2, 0.705=129.5)',
        Math.abs(upFib[0.382] - 161.8) < 1e-9 && Math.abs(upFib[0.618] - 138.2) < 1e-9 && Math.abs(upFib[0.705] - 129.5) < 1e-9,
        JSON.stringify(upFib));
    ok('fib: drawing extensions are SIGNED and labeled (1.272=227.2, 1.618=261.8, 2=300 on the up-leg; kind=extension)',
        Math.abs(upFib[1.272] - 227.2) < 1e-9 && Math.abs(upFib[1.618] - 261.8) < 1e-9 && Math.abs(upFib[2] - 300) < 1e-9
        && (fibEval(100, 200).fibLevels ?? []).every(f => f.kind === (f.ratio > 1 ? 'extension' : 'retracement')));
    const downFib = fibPrices(200, 100);
    ok('fib: a down-leg 200→100 extends DOWNWARD (1.272=72.8, 1.618=38.2) with mirrored retracements (0.382=138.2, 0.618=161.8)',
        Math.abs(downFib[0.382] - 138.2) < 1e-9 && Math.abs(downFib[0.618] - 161.8) < 1e-9
        && Math.abs(downFib[1.272] - 72.8) < 1e-9 && Math.abs(downFib[1.618] - 38.2) < 1e-9,
        JSON.stringify(downFib));
    const deepFib = fibPrices(200, 80);
    ok('fib: a deep leg 200→80 omits the non-positive 2.0 extension (−160) and emits only positive prices',
        deepFib[2] === undefined && Math.abs(deepFib[1.272] - 47.36) < 1e-9 && Math.abs(deepFib[1.618] - 5.84) < 1e-9
        && Object.values(deepFib).every(v => v > 0) && Math.abs(deepFib[0.382] - 125.84) < 1e-9,
        JSON.stringify(deepFib));
    const parityTape = [];
    for (let i = 0; i < 50; i++) {
        const close = 101 + 2 * i;
        parityTape.push(candle(i * 3_600_000, close - 1, i === 49 ? 200 : close + 1, i === 0 ? 100 : close - 2, close, 10));
    }
    const cfl = ta.calculateFibonacciLevels(parityTape);
    const cfl382 = cfl.levels.find(l => l.ratio === '0.382');
    const cflExt = cfl.levels.find(l => l.ratio === '1.272');
    ok('fib: calculateFibonacciLevels agrees with the drawing tool on the same 100→200 swing (0.382=161.8 both ways)',
        cfl.trend === 'up' && cfl382 !== undefined && Math.abs(cfl382.price - upFib[0.382]) < 1e-9,
        cfl382 && JSON.stringify(cfl382));
    ok('fib: calculateFibonacciLevels carries the OTE + labeled extensions (1.272 ext = 227.2)',
        cfl.levels.some(l => l.ratio === '0.705' && l.kind === 'retracement')
        && cflExt !== undefined && cflExt.kind === 'extension' && Math.abs(cflExt.price - 227.2) < 1e-9);
    ok('fib: activeSwingFib levels carry kind labels and its extensions project from the leg start',
        fib !== null && fib.levels.every(l => l.kind === 'retracement' || l.kind === 'extension')
        && fib.levels.filter(l => l.kind === 'extension').every(l => Math.abs(l.price - (fib.from.price + Number(l.ratio) * (fib.to.price - fib.from.price))) < 1e-9));
};

// A gap by construction: the first high is 100, the third low 102. Later candles fill it. Five candles before it
// reach the minimum of ten.
const checkGaps = () => {
    const imb = loadModule('src/services/market/imbalanceCore');
    const fillers = [];
    for (let i = 0; i < 5; i++) fillers.push(candle(i * 60_000, 100 - i * 0.1, 100.2 - i * 0.1, 99.0 + i * 0.05, 99.6, 10));
    const imbTape = [
        ...fillers,
        candle(5 * 60_000, 100, 100, 98.5, 99.5, 10),
        candle(6 * 60_000, 101, 104.5, 100.5, 104, 30),   // displacement body 3×ATR(1)
        candle(7 * 60_000, 104, 105, 102, 104.5, 10),     // gap [100, 102]
        candle(8 * 60_000, 104.5, 105, 103, 104, 10),     // does not reach the gap
        candle(9 * 60_000, 104, 104.5, 101.5, 103, 10),   // dips to 101.5 → 25% into the gap
        candle(10 * 60_000, 103, 103.5, 102.5, 103, 10),
        candle(11 * 60_000, 103, 103.2, 102.8, 103, 10),
    ];
    const imbs = imb.readImbalances(imbTape, 1);
    ok('imbalance: the constructed FVG is sized/displaced and reads partial fill at 25%',
        imbs !== null && imbs.length === 1 && imbs[0].direction === 'bullish'
        && Math.abs(imbs[0].top - 102) < 1e-9 && Math.abs(imbs[0].bottom - 100) < 1e-9
        && imbs[0].displacementAtr === 3 && imbs[0].fill === 'partial'
        && Math.abs(imbs[0].fillPct - 0.25) < 1e-9,
        imbs && JSON.stringify(imbs));
    ok('imbalance: a gap below the size or displacement floor is excluded, not reported',
        (() => {
            const weak = [
                ...fillers,
                candle(5 * 60_000, 100, 100, 99.5, 99.8, 10),
                candle(6 * 60_000, 100.1, 100.6, 100.05, 100.5, 10), // body 0.5×ATR, gap 0.2 — both floors fail
                candle(7 * 60_000, 100.5, 100.9, 100.2, 100.8, 10),
                candle(8 * 60_000, 100.8, 101, 100.4, 100.6, 10),
                candle(9 * 60_000, 100.6, 100.8, 100.3, 100.5, 10),
                candle(10 * 60_000, 100.5, 100.7, 100.4, 100.6, 10),
                candle(11 * 60_000, 100.6, 100.8, 100.5, 100.7, 10),
            ];
            return imb.readImbalances(weak, 1)?.length === 0;
        })());
};

// Two highs 0.3 apart are one zone. A steady rise reads as expensive.
const checkZones = () => {
    const zn = loadModule('src/services/market/zonesCore');
    const zoneTape = [];
    for (let i = 0; i < 40; i++) {
        // Highs at 10.0 and 10.3.
        const h = i === 2 ? 10 : i === 6 ? 10.3 : i === 10 ? 11 : i === 14 ? 9 : 9.5;
        const l = i === 4 ? 8 : i === 8 ? 8.2 : i === 12 ? 8.4 : i === 16 ? 8.6 : (i % 2 ? 8.9 : 9.1);
        zoneTape.push(candle(i * 60_000, (h + l) / 2, Math.max(h, l + 0.1), l, (h + l) / 2, 5));
    }
    const zonesRead = zn.readSrZones(zoneTape, 1);
    ok('zones: pivots within the cluster tolerance merge into ONE touch-counted supply zone',
        zonesRead !== null && zonesRead.zones.some(z =>
            z.kind === 'supply' && z.touches >= 2 && Math.abs(z.top - 10.3) < 0.35 && Math.abs(z.bottom - 10) < 0.35),
        zonesRead && JSON.stringify(zonesRead.zones));
    ok('zones: a thin window or flat ATR refuses rather than zeroing',
        zn.readSrZones(zoneTape.slice(0, 10), 1) === null && zn.readSrZones(zoneTape, 0) === null);
};

// A range of 45 candles, then a dip under its low on 2.5 times the volume. The newest closed candle is not part of
// the range, or the dip could never be seen.
const checkWyckoff = () => {
    const wy = loadModule('src/services/market/wyckoffCore');
    const wyTape = [];
    for (let i = 0; i < 45; i++) {
        const up = i % 2 === 0;
        wyTape.push(candle(i * 3_600_000, up ? 100 : 102, up ? 102 : 102.2, up ? 99.8 : 100, up ? 102 : 100, 10));
    }
    // The wick goes below 99.8, and it closes back inside.
    wyTape.push(candle(45 * 3_600_000, 100, 101, 99.0, 100.8, 25));
    wyTape.push(candle(46 * 3_600_000, 100.8, 101.2, 100.2, 101, 10)); // forming tail
    const wyRead = wy.readWyckoff(wyTape, 1);
    const wySpring = wyRead?.events.find(e => e.kind === 'spring');
    ok('wyckoff: the range qualifies and the sweep-with-volume reads a MEDIUM-confidence spring',
        wyRead !== null && wyRead.range !== null && wySpring !== undefined
        && wySpring.confidence === 'medium' && wySpring.volumeRatio >= 1.2
        && wyRead.bias === 'accumulative',
        wyRead && JSON.stringify(wyRead.events));
    // Without the volume it is only a weak sign.
    const wyTapeQuiet = wyTape.slice(0, 45).concat([
        candle(45 * 3_600_000, 100, 101, 99.0, 100.8, 10),
        candle(46 * 3_600_000, 100.8, 101.2, 100.2, 101, 10),
    ]);
    const wyQuiet = wy.readWyckoff(wyTapeQuiet, 1);
    const quietSpring = wyQuiet?.events.find(e => e.kind === 'spring');
    ok('wyckoff: a spring without the volume condition is flagged LOW, never upgraded',
        quietSpring !== undefined && quietSpring.confidence === 'low',
        wyQuiet && JSON.stringify(quietSpring));
};

// The drawn price is the computed one, to the last digit.
const checkDrawnLevels = () => {
    const adapter = loadModule('src/services/analysis/marketTools');
    const deep = 104.123456789;
    const profSet = adapter.drawableLevelsFor('volume_profile', { values: { poc: deep, value_area_high: 106.5, value_area_low: 103.25 } });
    ok('drawable: the POC price passes through EXACTLY — no restatement, no rounding drift',
        profSet !== null && profSet.hlines.find(h => h.label === 'POC')?.price === deep,
        profSet && JSON.stringify(profSet.hlines));
    ok('drawable: the value area draws as lines AND a zone, from the same numbers',
        profSet !== null && profSet.zones.length === 1
        && profSet.zones[0].top === 106.5 && profSet.zones[0].bottom === 103.25);
    ok('drawable: the items filter keeps only the asked labels',
        (() => {
            const filtered = adapter.drawableLevelsFor('volume_profile', { values: { poc: deep, value_area_high: 106.5, value_area_low: 103.25 } }, ['POC']);
            return filtered !== null && filtered.hlines.length === 1 && filtered.hlines[0].label === 'POC' && filtered.zones.length === 0;
        })());
    ok('drawable: filled FVGs are NOT drawn — an unfilled gap is the tradable one',
        (() => {
            const set = adapter.drawableLevelsFor('imbalances', { values: { gaps: [
                { direction: 'bullish', top: 102, bottom: 100, fill: 'untouched' },
                { direction: 'bearish', top: 99, bottom: 97, fill: 'filled' },
            ] } });
            return set !== null && set.zones.length === 1 && set.zones[0].top === 102;
        })());
    ok('drawable: a tool with no standard drawing is refused by the extractor',
        adapter.drawableLevelsFor('trade_math', { values: {} }) === null);
    ok('drawable: a null-values envelope (unavailable tool) draws nothing',
        adapter.drawableLevelsFor('vwap', { values: null }) === null);
};

module.exports = [
    checkRegime,
    checkTradeMath,
    checkClosedCandles,
    checkSwingsAndFibonacci,
    checkGaps,
    checkZones,
    checkWyckoff,
    checkDrawnLevels,
];
