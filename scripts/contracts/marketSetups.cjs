'use strict';
/** Derivatives, two coins compared, and named setups. */

const { ok, loadModule, candle } = require('./kit.cjs');

// Price and open interest, funding that lasts, and the ranges for each word.
const checkDerivatives = () => {
    const dv = loadModule('src/services/market/derivativesCore');
    const pr = (xs) => xs.map((c, i) => ({ t: i * 3_600_000, close: c }));
    const or = (xs) => xs.map((c, i) => ({ t: i * 3_600_000, oi: c }));
    ok('derivatives: the four price/OI quadrants name who is acting',
        dv.oiPriceState(pr([100, 101, 102]), or([1000, 1050, 1100])).quadrant === 'new_longs'
        && dv.oiPriceState(pr([100, 99.5, 98]), or([1000, 1050, 1100])).quadrant === 'new_shorts'
        && dv.oiPriceState(pr([100, 101, 102]), or([1000, 950, 900])).quadrant === 'short_covering'
        && dv.oiPriceState(pr([100, 99.5, 98]), or([1000, 950, 900])).quadrant === 'long_liquidation');
    ok('derivatives: inside the declared deadband the quadrant is flat, not forced',
        dv.oiPriceState(pr([100, 100.02, 100.05]), or([1000, 1000, 1000])).quadrant === 'flat');
    ok('quadrant: a price move on unchanged open interest is flat, never a liquidation',
        dv.oiPriceState(pr([100, 102, 104.34]), or([1000, 1000.2, 1000.5])).quadrant === 'flat'
        && dv.oiPriceState(pr([100, 98, 95.66]), or([1000, 999.8, 999.5])).quadrant === 'flat');
    const oiLong = dv.oiPriceState(pr(Array.from({ length: 25 }, (_, i) => 100)), or(Array.from({ length: 25 }, (_, i) => 1000 + i * 10)));
    ok('derivatives: OI change over the standard horizons matches the hand arithmetic',
        oiLong !== null && oiLong.oiChange['24h'] === 24 && Math.abs(oiLong.oiChange['4h'] - 3.33) < 0.01
        && Math.abs(oiLong.oiChange['1h'] - 0.81) < 0.01,
        oiLong && JSON.stringify(oiLong.oiChange));
    ok('derivatives: divergence needs PERSISTENCE — three aligned opposing bars, not one',
        dv.oiPriceState(pr([100, 101, 102, 103]), or([1000, 990, 980, 970])).divergence.kind === 'price_up_oi_down'
        && dv.oiPriceState(pr([100, 101, 102, 103]), or([1000, 990, 995, 980])).divergence.kind === null,
        JSON.stringify(dv.oiPriceState(pr([100, 101, 102, 103]), or([1000, 990, 995, 980])).divergence));
    ok('derivatives: funding percentile, declared extreme floor, and drift',
        (() => {
            const hist = Array.from({ length: 8 }, (_, i) => ({ t: i * 28_800_000, rate: 0.0001 }));
            const spiky = dv.fundingState(hist, 0.0008, pr([100, 101, 102]), null, 0);
            const mild = dv.fundingState(hist, 0.0001, pr([100, 101, 102]), null, 0);
            return spiky.percentile === 100 && spiky.extreme === true && mild.extreme === false;
        })());
    ok('derivatives: price up while funding persistently falls reads the divergence; settlement time is honest',
        (() => {
            const hist = [
                { t: 0, rate: 0.0003 }, { t: 1, rate: 0.0003 }, { t: 2, rate: 0.0003 },
                { t: 3, rate: 0.0001 }, { t: 4, rate: 0.0001 }, { t: 5, rate: 0.0001 },
            ];
            const st = dv.fundingState(hist, null, pr([100, 101, 102]), 90 * 60_000, 0);
            return st.divergence === 'price_up_funding_falling' && st.minutesToSettlement === 90;
        })(), JSON.stringify(dv.fundingState([
            { t: 0, rate: 0.0003 }, { t: 1, rate: 0.0003 }, { t: 2, rate: 0.0003 },
            { t: 3, rate: 0.0001 }, { t: 4, rate: 0.0001 }, { t: 5, rate: 0.0001 },
        ], null, pr([100, 101, 102]), 0, 0)));
    ok('derivatives: positioning labels each ratio with or against the trend',
        (() => {
            const ps = dv.positioningState({ takerRatio: 1.4, topTraderRatio: 0.8, longShortRatio: 1.1 }, pr([100, 101, 102]));
            return ps.trend === 'up' && ps.taker.read.includes('WITH the uptrend')
                && ps.topTraders.read.includes('AGAINST the uptrend');
        })());
    ok('derivatives: liquidation intensity lands in the declared bands (<2 / 2–5 / >5%)',
        dv.liquidationRisk({ liquidationsUsd: 1500, oiUsd: 100_000, dominantSide: 'longs' }).band === 'normal'
        && dv.liquidationRisk({ liquidationsUsd: 3000, oiUsd: 100_000, dominantSide: 'longs' }).band === 'stressed'
        && dv.liquidationRisk({ liquidationsUsd: 6000, oiUsd: 100_000, dominantSide: 'shorts' }).band === 'cascade');
    ok('derivatives: a liquidation feed that just started returns available:false with the reason — never "quiet"',
        (() => {
            const early = dv.liquidationRisk({ liquidationsUsd: null, oiUsd: 100_000, dominantSide: null, unavailableReason: 'collecting' });
            return early.available === false && early.reason.includes('just started');
        })());
};

// Two coins that move exactly opposite.
const checkCrossMarket = () => {
    const cm = loadModule('src/services/market/crossMarketCore');
    const btcCloses = Array.from({ length: 31 }, (_, i) => 100 + i);
    const mirror = btcCloses.map(c => c * 2); // alt = 2 × BTC: ratio pinned at 2
    const mirrorRead = cm.btcRelative(mirror, btcCloses, null, 30);
    ok('cross-market: an alt pinned at 2× BTC has ratio z 0, correlation 1, beta 1',
        mirrorRead !== null && Math.abs(mirrorRead.ratioZScore) < 1e-9
        && mirrorRead.correlationBtc === 1 && Math.abs(mirrorRead.betaBtc - 1) < 1e-9
        && mirrorRead.ratioMomentumPct === 0,
        mirrorRead && JSON.stringify({ z: mirrorRead.ratioZScore, c: mirrorRead.correlationBtc, b: mirrorRead.betaBtc }));
    ok('cross-market: a flat alt against a falling BTC reads stretched (z > 1.5, positive momentum)',
        (() => {
            const flat = Array.from({ length: 31 }, () => 10);
            const falling = Array.from({ length: 31 }, (_, i) => 130 - i);
            const r = cm.btcRelative(flat, falling, null, 30);
            return r !== null && r.ratioZScore > 1.5 && r.ratioMomentumPct > 20;
        })());
    ok('cross-market: a perfect inverse mirror correlates at −1',
        (() => {
            // Each return is the exact opposite of BTC's. 300 − BTC would only be close to that.
            const inv = [100];
            for (let i = 1; i < btcCloses.length; i++) {
                const r = (btcCloses[i] - btcCloses[i - 1]) / btcCloses[i - 1];
                inv.push(inv[i - 1] * (1 - r));
            }
            const r = cm.btcRelative(inv, btcCloses, null, 30);
            return r !== null && r.correlationBtc !== null && r.correlationBtc < -0.99;
        })());

    ok('cross-market: the RS rank orders the set, ties keep the better rank',
        (() => {
            const ranks = cm.relativeStrengthRank('ALT', 2, [
                { symbol: 'P1', windowReturnPct: 5 }, { symbol: 'P2', windowReturnPct: 1 }, { symbol: 'P3', windowReturnPct: -3 },
            ]);
            const alt = ranks.find(r => r.symbol === 'ALT');
            return ranks.length === 4 && alt.rank === 2 && alt.setSize === 4
                && ranks[0].symbol === 'P1' && ranks[3].symbol === 'P3';
        })());
};

// Setups found from several readings. Each case is built by hand, so its reasons and its stop can be checked.
const checkPlaybooks = () => {
    const pb = loadModule('src/services/market/playbooksCore');
    const mk2 = (time, o, h, l, c, v = 10) => candle(time, o, h, l, c, v);
    const ctxOf = (over) => ({
        candles: [], atr: 1, regime: null, structure: null, wyckoff: null, flow: null,
        ib: null, failedExtension: null, rotation: null, dayOpen: null, profile: null,
        sessionVwap: null, sweeps: [], keyLevels: [], ...over,
    });
    const emaVal = pb.emaSeries(Array.from({ length: 20 }, (_, i) => i + 1), 20);
    ok('playbooks: the EMA seeds with the 20-bar SMA and steps once to the hand value',
        emaVal.length === 1 && Math.abs(emaVal[0] - 10.5) < 1e-9
        && (() => {
            const two = pb.emaSeries(Array.from({ length: 21 }, (_, i) => i + 1), 20);
            return two.length === 2 && Math.abs(two[1] - 11.5) < 1e-9; // 21·(2/21) + 10.5·(19/21)
        })());

    // A close above the 20-candle high, then back inside.
    const tsCandles = [];
    for (let i = 0; i < 23; i++) tsCandles.push(mk2(i * 60_000, 100, 100.5, 99.5, 100));
    tsCandles.push(mk2(23 * 60_000, 100, 101.5, 99.8, 101));   // breakout bar
    tsCandles.push(mk2(24 * 60_000, 100.2, 100.8, 100, 100.2)); // failure bar
    const tsMatch = pb.scanPlaybooks(ctxOf({ candles: tsCandles, atr: 1 }))
        .find(m => m.playbook === 'turtle_soup');
    ok('playbooks: the failed 20-bar breakout fades SHORT with the breakout extreme as invalidation',
        tsMatch !== undefined && tsMatch.side === 'short' && Math.abs(tsMatch.invalidation - 101.5) < 1e-9,
        tsMatch && JSON.stringify(tsMatch));

    // Above the first hour's high, then closed back inside: trade against it.
    const ibCtx = ctxOf({
        candles: Array.from({ length: 30 }, (_, i) => mk2(i * 60_000, 100, 100.4, 99.6, 100)),
        atr: 1,
        ib: { high: 100.5, low: 99.5, width: 1, widthAtr: 1, widthPercentile: 50, priorDaysUsed: 10 },
        failedExtension: { side: 'above_ib_high', failed: true, maxExtensionAtr: 2.5, detail: 'extended 2.5×ATR beyond the IB high, closed back inside' },
        dayOpen: 100,
    });
    const ibMatch = pb.scanPlaybooks(ibCtx).find(m => m.playbook === 'failed_ib_extension');
    ok('playbooks: the failed IB extension fades toward the IB with the extension extreme as invalidation',
        ibMatch !== undefined && ibMatch.side === 'short' && Math.abs(ibMatch.invalidation - 103) < 1e-9,
        ibMatch && JSON.stringify(ibMatch));

    // Only medium confidence or more is a setup.
    const springCandle = mk2(20 * 60_000, 100, 101, 98.5, 100.8, 25);
    const wyCtx = ctxOf({
        candles: (() => {
            const cs = Array.from({ length: 30 }, (_, i) => mk2(i * 60_000, 100, 100.4, 99.6, 100));
            cs[20] = springCandle;
            return cs;
        })(),
        atr: 1,
        wyckoff: {
            range: { top: 102, bottom: 99.8, bars: 30, widthAtr: 1.2, medianVolume: 10 },
            events: [{ kind: 'spring', time: 20 * 60_000, level: 99.8, volumeRatio: 2.5, confidence: 'medium', detail: 'swept under the range low and closed back inside on 2.5× median volume' }],
            bias: 'accumulative',
            thresholds: { maxWidthAtr: 3, minVolumeRatio: 1.2, sosDisplacementAtr: 1, rangeBars: 30 },
            barsUsed: 31,
            note: '',
        },
    });
    const springMatch = pb.scanPlaybooks(wyCtx).find(m => m.playbook === 'wyckoff_spring');
    ok('playbooks: the volume-confirmed spring tags LONG with the spring wick as invalidation',
        springMatch !== undefined && springMatch.side === 'long' && Math.abs(springMatch.invalidation - 98.5) < 1e-9,
        springMatch && JSON.stringify(springMatch));
    ok('playbooks: a LOW-confidence spring candidate is NOT a setup',
        (() => {
            const quiet = { ...wyCtx, wyckoff: { ...wyCtx.wyckoff, events: [{ ...wyCtx.wyckoff.events[0], confidence: 'low' }] } };
            return pb.scanPlaybooks(quiet).find(m => m.playbook === 'wyckoff_spring') === undefined;
        })());

    // Both must point the same way, and the shift must be confirmed.
    const sweepCtx = ctxOf({
        candles: Array.from({ length: 30 }, (_, i) => mk2(i * 60_000, 100, 100.4, 99.6, 100)),
        atr: 1,
        structure: { swings: [], labels: [], trend: 'downtrend', lastBreak: { kind: 'BOS', direction: 'bearish', level: 105, time: 0 }, barsUsed: 30 },
        sweeps: [{ side: 'bearish', levelLabel: 'equal_levels', level: 110, extreme: 111, status: 'confirmed', sweepIndex: 3, confirmIndex: 4, barsElapsed: 5, reclaimed: true, structureBroken: true, confirmationLevel: 105, zone: { top: 111, bottom: 110 }, text: '' }],
    });
    const sweepMatch = pb.scanPlaybooks(sweepCtx).find(m => m.playbook === 'sweep_structure_shift');
    ok('playbooks: a confirmed sweep whose side matches the structure break tags SHORT (high confidence)',
        sweepMatch !== undefined && sweepMatch.side === 'short' && sweepMatch.confidence === 'high'
        && Math.abs(sweepMatch.invalidation - 111) < 1e-9,
        sweepMatch && JSON.stringify(sweepMatch));
    ok('playbooks: a sweep AGAINST the structure break does not fire',
        (() => {
            const opposed = { ...sweepCtx, sweeps: [{ ...sweepCtx.sweeps[0], side: 'bullish' }] };
            return pb.scanPlaybooks(opposed).find(m => m.playbook === 'sweep_structure_shift') === undefined;
        })());

    // Heavy volume that does not move price, close to a key level: trade against that side.
    const absBar = mk2(29 * 60_000, 100, 100.6, 99.4, 100, 40);
    const absCtx = ctxOf({
        candles: (() => {
            const cs = Array.from({ length: 30 }, (_, i) => mk2(i * 60_000, 100, 100.4, 99.6, 100));
            cs[29] = absBar;
            return cs;
        })(),
        atr: 1,
        flow: { events: [{ time: 29 * 60_000, kind: 'absorption', side: 'buy', volumeZ: 2.4, detail: 'volume 2.4σ into a 0.2×ATR range', estimate: true }], windowBars: 60 },
        keyLevels: [100],
    });
    const absMatch = pb.scanPlaybooks(absCtx).find(m => m.playbook === 'absorption_reversal');
    ok('playbooks: buys absorbed at a key level tag SHORT with the bar high as invalidation',
        absMatch !== undefined && absMatch.side === 'short' && Math.abs(absMatch.invalidation - 100.6) < 1e-9,
        absMatch && JSON.stringify(absMatch));

    // A strong trend (ADX of 30 or more), a close within half an ATR of the rising average: long.
    const pullCloses = [];
    for (let i = 0; i < 20; i++) pullCloses.push(100 + i * 0.5);
    pullCloses.push(110, 110.5, 111, 111.5, 112);
    pullCloses.push(110, 108.5, 107.5, 107.2, 107.1); // last close 0.4 off the EMA — inside 0.5×ATR, off the boundary
    const pullCtx = ctxOf({
        candles: pullCloses.map((c, i) => mk2(i * 60_000, c, c + 0.5, c - 0.5, c)),
        atr: 1,
        regime: {
            regimeId: 'trend:normal:30', direction: 'trend', directionStrength: 45, efficiency: 0.7,
            volatility: 'normal', atrPercentile: 50, bbwPercentile: 50, dwell: 20,
            thresholds: { adxTrend: 25, adxRange: 20, efficiencyConfirm: 0.35, volHigh: 80, volCompressed: 20 },
            barsUsed: 30,
        },
    });
    const pullMatch = pb.scanPlaybooks(pullCtx).find(m => m.playbook === 'trend_pullback');
    ok('playbooks: the Holy-Grail shape (ADX 45, close at the rising 20 EMA) tags LONG with the pullback swing as invalidation',
        pullMatch !== undefined && pullMatch.side === 'long' && Math.abs(pullMatch.invalidation - 106.6) < 1e-9,
        pullMatch && JSON.stringify(pullMatch));

    ok('playbooks: a quiet context fires nothing — no match is a reading',
        pb.scanPlaybooks(ctxOf({
            candles: Array.from({ length: 30 }, (_, i) => mk2(i * 60_000, 100, 100.4, 99.6, 100)),
            atr: 1,
        })).length === 0);
};

module.exports = [checkDerivatives, checkCrossMarket, checkPlaybooks];
