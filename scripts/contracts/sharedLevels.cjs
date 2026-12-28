'use strict';
/** Every part of the app has the same definition of a level. */

const { ok, readSource, readTaLibrary, readTechnicalReads, loadModule } = require('./kit.cjs');

// Levels have one definition too. Each part is compared with a copy of what it used before, and the copy may not come
// back.
const checkSharedLevels = () => {
    const ta = loadModule('src/services/analysis/TechnicalAnalysisService');
    const vp = loadModule('src/services/market/volumeProfileCore.ts');
    // Two days of hourly candles, with much volume near the bottom and less near the top.
    const DAY = 86_400_000;
    const t0 = Math.floor(1_700_000_000_000 / DAY) * DAY;
    const tape = [];
    let px = 97_000;
    for (let i = 0; i < 48; i += 1) {
        px = +(px + Math.sin(i / 2.7) * 180 + (i % 5) * 11).toFixed(2);
        tape.push({
            time: t0 + i * 3_600_000, open: px - 40, high: px + 120 + (i % 4) * 9, low: px - 130 - (i % 3) * 7,
            close: px, volume: i === 30 ? 0 : 50 + ((i * 37) % 23) + (px < 96_900 ? 40 : 0),
        });
    }

    // The volume profile in the AI's packet, against one that splits each candle evenly over 50 prices.
    const oldPacketProfile = (klines) => {
        const minPrice = Math.min(...klines.map(k => k.low));
        const maxPrice = Math.max(...klines.map(k => k.high));
        const n = 50; const size = (maxPrice - minPrice) / n; const by = new Map();
        for (const k of klines) {
            const lowB = Math.floor((k.low - minPrice) / size);
            const highB = Math.min(Math.floor((k.high - minPrice) / size), n - 1);
            const span = Math.max(1, highB - lowB + 1);
            for (let b = lowB; b <= highB; b++) by.set(b, (by.get(b) || 0) + k.volume / span);
        }
        let maxV = 0; let pocB = 0;
        by.forEach((v, b) => { if (v > maxV) { maxV = v; pocB = b; } });
        const total = [...by.values()].reduce((a, b) => a + b, 0);
        let area = by.get(pocB) || 0; let lo = pocB; let hi = pocB;
        while (area < total * 0.7 && (lo > 0 || hi < n - 1)) {
            const lv = lo > 0 ? by.get(lo - 1) || 0 : 0; const hv = hi < n - 1 ? by.get(hi + 1) || 0 : 0;
            if (lv >= hv && lo > 0) { lo--; area += lv; } else if (hi < n - 1) { hi++; area += hv; } else break;
        }
        const r2 = (v) => Math.round(v * 100) / 100;
        return { poc: r2(minPrice + (pocB + 0.5) * size), valueAreaHigh: r2(minPrice + (hi + 1) * size), valueAreaLow: r2(minPrice + lo * size) };
    };
    const packet = ta.calculateAdvancedVolume(tape).volumeProfile;
    const tool = vp.buildVolumeProfile(tape);
    ok('O-168 D7: the packet\'s POC / VAH / VAL are the volume_profile tool\'s on the same candles',
        tool !== null && packet.poc === tool.poc && packet.valueAreaHigh === tool.valueAreaHigh && packet.valueAreaLow === tool.valueAreaLow,
        JSON.stringify({ packet, tool: tool && { poc: tool.poc, vah: tool.valueAreaHigh, val: tool.valueAreaLow } }));
    // This market has two peaks of volume, and the rule decides which one is the POC. Weighted by how much of the
    // candle covers a price, it is the upper one. Both results are checked, so a change to either rule shows here.
    const old = oldPacketProfile(tape);
    ok('O-168 D7: the copy it replaced still reads the recorded levels on this tape (the fixture did not drift)',
        old.poc === 97838.86 && old.valueAreaHigh === 98635.48 && old.valueAreaLow === 97472.85, JSON.stringify(old));
    ok('O-168 D7: the packet reads the recorded canonical levels — the POC moved to the other cluster, +219.74',
        packet.poc === 98058.6 && packet.valueAreaHigh === 98484.8 && packet.valueAreaLow === 97318.5, JSON.stringify(packet));
    ok('O-168 D7: a window at one price reads that price as POC and value area (was: rounded to 2 dp)',
        (() => { const one = ta.calculateAdvancedVolume(Array.from({ length: 30 }, (_, i) => ({ time: t0 + i * 3_600_000, open: 0.000123, high: 0.000123, low: 0.000123, close: 0.000123, volume: 5 }))).volumeProfile;
            return one.poc === 0.000123 && one.valueAreaHigh === 0.000123 && one.shape === 'single_cluster'; })());
    ok('O-168 D7: TechnicalAnalysisService keeps no private profile bucketing, and the core bins in one place',
        !/volumeByBucket|kline\.volume \/ span/.test(readTechnicalReads())
        && (readSource('src/services/market/volumeProfileCore.ts').match(/overlap \/ span/g) || []).length === 1);

    // The pivots of `get_indicators` use the whole previous day, and R3 and S3 are H + 2(PP − L) and L − 2(H − PP).
    const tl = loadModule('src/services/analysis/taLibrary.ts');
    const oldBarPivots = (bars) => {
        const p = bars[bars.length - 2]; const pp = (p.high + p.low + p.close) / 3; const range = p.high - p.low;
        const r = (n) => Math.round(n * 1e4) / 1e4;
        return { pp: r(pp), r1: r(2 * pp - p.low), r2: r(pp + range), r3: r(pp + 2 * range), s1: r(2 * pp - p.high), s2: r(pp - range), s3: r(pp - 2 * range) };
    };
    const lib = tl.pivotPoints(tape);
    const pk = ta.calculatePivotPoints(tape);
    const KEYS = ['pp', 'r1', 'r2', 'r3', 's1', 's2', 's3'];
    ok('O-168 D8: get_indicators\' pivots are the packet\'s — daily anchor, same scope, equal to each one\'s display rounding (≤ 0.005)',
        lib.scope === 'daily' && pk.scope === 'daily' && KEYS.every(k => Math.abs(lib[k] - pk[k]) <= 0.005),
        JSON.stringify({ lib, pk }));
    // A whole day has about five times the range of one candle, so the levels are further apart.
    const was = oldBarPivots(tape);
    ok('O-168 D8: against the bar-anchored copy, the R1–S1 band widens from one hour\'s range to the day\'s',
        (lib.r1 - lib.s1) > 4 * (was.r1 - was.s1), JSON.stringify({ was, now: lib }));
    ok('O-168 D8: with no day boundary the levels say tf-relative, and both pivot paths read the one session picker',
        tl.pivotPoints(tape.slice(0, 5).map(k => ({ ...k, time: 0 }))).scope === 'tf-relative'
        && !/bars\[bars\.length - 2\]/.test(readTaLibrary())
        && /pivotSession\(/.test(readTechnicalReads())
        && !/completedDays/.test(readTechnicalReads()));

    // A swing needs two lower highs, or higher lows, on each side, so a single wiggle is not one. Equal highs and lows
    // have a softer rule of their own, in `equalLevels.ts`, so that walls of equal wicks still show.
    const sw = loadModule('src/services/market/swingStructureCore.ts');
    const smc = loadModule('src/services/market/structure/equalLevels.ts');
    const ncs = loadModule('src/services/analysis/NumericChartService.ts');
    const levels = ncs.generateNumericChartData(tape, '1h').keyLevels;
    const recent = sw.findSwings(tape, 2).filter(s => s.index >= tape.length - 20);
    const lastOfKind = (kind) => { const hits = recent.filter(s => s.kind === kind); return hits.length ? hits[hits.length - 1].price : undefined; };
    ok('O-168 D9: the chart data\'s swing high / low are the latest findSwings(k=2) swings among the newest 20 bars',
        levels.swingHigh === lastOfKind('high') && levels.swingLow === lastOfKind('low'),
        JSON.stringify({ levels: { h: levels.swingHigh, l: levels.swingLow }, want: { h: lastOfKind('high'), l: lastOfKind('low') } }));
    ok('O-168 D9: NumericChartService keeps no private one-bar fractal',
        !/sortedKlines\[i - 1\]\.high/.test(readSource('src/services/analysis/NumericChartService.ts')));
    const tweezerTape = [90, 95, 100, 100, 95, 90, 92, 92, 92, 92, 92, 90].map((h, i) => ({
        time: t0 + i * 3_600_000, open: h - 2, high: h, low: h - 4, close: h - 1, volume: 100,
    }));
    const eqExt = smc.equalLevelExtremes(tweezerTape);
    ok('O-168 Option B: equalLevelExtremes captures adjacent equal-wick tops while rejecting flat shelves',
        eqExt.highs.filter(x => x.p === 100).length === 2 && eqExt.highs.filter(x => x.p === 92).length === 0,
        JSON.stringify(eqExt.highs));
};

// Values that can't be measured: a nonsense price is refused, missing flow is "unavailable", and candles before an
// average exists are no gaps. The text on a Fibonacci drawing names the same levels that are drawn.
const checkUnmeasurableValues = () => {
    const adv = loadModule('src/services/trade/adversaryReview.ts');
    const prop = loadModule('src/services/trade/proposedTrade.ts');
    const flow = loadModule('src/services/market/orderFlowCore.ts');
    const vol = loadModule('src/services/market/volRegimeCore.ts');
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
    const draw = loadModule('src/services/trade/chartDrawings.ts');
    const geo = loadModule('src/services/trade/chartGeometry.ts');
    const badPlan = { planId: 'x', symbol: 'BTCUSDT', direction: 'Short', entry: 100, stopLoss: 102, takeProfits: [-5] };
    ok('adversary fallback: a non-positive target is VETOed, not scored',
        adv.fallbackAdversaryVerdict({ plan: badPlan, markPrice: null, atr: 2, candles: [] }).verdict === 'VETO');
    const parsed = prop.parseTradeProposal(badPlan);
    ok('present_trade parse: a non-positive target is refused before quoting a ratio',
        !parsed.proposal && /positive/.test(parsed.error || ''));
    const tape = Array.from({ length: 40 }, (_, i) => ({ open: 100 + i, high: 101 + i, low: 99 + i, close: 100 + i, volume: 100, takerBuyVolume: 50 }));
    const vpinOut = flow.vpin(tape, { minBuckets: 5, targetBuckets: 10 });
    ok('vpin: a rolling window longer than the built buckets is unavailable, not a throw',
        vpinOut.available === false && vpinOut.vpin === null && /rolling window/.test(vpinOut.reason || ''));
    const gap = vol.ema20GapStreak(Array.from({ length: 21 }, (_, i) => ({ open: 100 + i, high: 100.2 + i, low: 99.8 + i, close: 100 + i, volume: 10, takerBuyVolume: 5 })));
    ok('ema20GapStreak: bars before EMA(20) exists are not gap bars',
        gap.streak <= 2 && gap.maGapBarSetup === false);
    const rr = loadModule('src/utils/riskReward.ts');
    ok('shared signed R:R: a non-positive target is never quoted as a reward',
        rr.plannedRiskRewardSigned({ direction: 'Short', entry: 100, stopLoss: 102, takeProfits: [-5] }).ratio === 0);
    const text = draw.describeDrawingsForModel([{ id: 'f1', shortId: '#D1', kind: 'fib', color: '#fff', createdAt: 0, points: [{ t: 0, p: 100 }, { t: 1, p: 200 }] }]);
    ok('fib drawing description: extensions come from the shared geometry table',
        geo.FIB_EXTENSION_RATIOS.every(r => text.includes(`${(r * 100).toFixed(1).replace(/\.0$/, '')}%=`)));
    const deep = draw.describeDrawingsForModel([{ id: 'f2', shortId: '#D2', kind: 'fib', color: '#fff', createdAt: 0, points: [{ t: 0, p: 200 }, { t: 1, p: 80 }] }]);
    ok('fib drawing description: a deep leg omits non-positive extensions',
        !deep.includes('200%=') && deep.includes('127.2%='));
};

module.exports = [checkSharedLevels, checkUnmeasurableValues];
