'use strict';
/** Simulations, sample sizes, risk of ruin and position size. */

const fs = require('fs');
const path = require('path');
const { ok, ROOT, loadModule, candle } = require('./kit.cjs');

// Simulations from the trader's own results, the risk of ruin, and options data.
const checkSimulations = () => {
    const ss = loadModule('src/services/market/swingStructureCore');
    const md = loadModule('src/services/analysis/MarketDataService');
    const mcC = {
        ...loadModule('src/services/analysis/monteCarlo/candleResample'),
        ...loadModule('src/services/analysis/monteCarlo/monteCarloReport'),
        ...loadModule('src/services/analysis/monteCarlo/ruinRisk'),
    };
    const jtC = loadModule('src/services/analysis/journalTools');
    const bootTape = [];
    let bootPrice = 100;
    for (let i = 0; i < 150; i++) {
        bootPrice *= 1 + ((i % 7) - 3) * 0.025;
        bootTape.push(candle(i * 3600000, bootPrice * 0.999, bootPrice * 1.004, bootPrice * 0.996, bootPrice, 10));
    }
    const bootCfg = { entry: 100, stopLoss: 95, takeProfits: [110], direction: 'Long', numSimulations: 400, maxSteps: 100, seed: 42, candles: bootTape };
    const bootA = mcC.simulateFromCandles(bootCfg);
    const bootB = mcC.simulateFromCandles(bootCfg);
    ok('monte carlo: the empirical bootstrap is deterministic, labeled, and resamples 150 closed bars',
        bootA !== null && bootB !== null && bootA.mode === 'empirical_bootstrap' && bootB.mode === 'empirical_bootstrap'
        && bootA.winRate === bootB.winRate && bootA.cvar95R === bootB.cvar95R && bootA.barsUsed === 150,
        bootA && JSON.stringify({ mode: bootA.mode, winRate: bootA.winRate, cvar95R: bootA.cvar95R, bars: bootA.barsUsed }));
    ok('monte carlo: the fee drag is charged — avgWin on a +10% TP lands strictly below 10%',
        bootA !== null && bootA.avgWinPercent > 0 && bootA.avgWinPercent < 10,
        bootA && JSON.stringify({ avgWin: bootA.avgWinPercent }));
    ok('monte carlo: the bootstrap reports the barrier odds, timing, tail MAE and CVaR95',
        bootA !== null && bootA.pHitTpBeforeSl > 0 && bootA.pHitTpBeforeSl <= 100
        && bootA.expectedBarsToBarrier >= 1 && bootA.tailMaeP95 >= 0 && typeof bootA.cvar95R === 'number');
    ok('monte carlo: under 100 closed bars the empirical bootstrap is REFUSED (null → gbm_fallback/refusal upstream)',
        mcC.simulateFromCandles({ ...bootCfg, candles: bootTape.slice(0, 50) }) === null);
    const ledgerRs = [];
    for (let i = 0; i < 25; i++) ledgerRs.push(i % 3 === 0 ? -1 : 2);
    const ruinLedger = mcC.ruinRiskFromTrades(ledgerRs, 10000, 5000, 99);
    ok('ruin: the ledger bootstrap carries the CVaR95 drawdown, the expected max drawdown and the sample count',
        ruinLedger !== null && ruinLedger.mode === 'ledger_bootstrap' && ruinLedger.samples === 25
        && ruinLedger.cvar95DrawdownPct >= ruinLedger.expectedMaxDrawdownPct && ruinLedger.expectedMaxDrawdownPct > 0,
        ruinLedger && JSON.stringify(ruinLedger));
    ok('ruin: under 20 settled outcomes the ledger bootstrap REFUSES (null)',
        mcC.ruinRiskFromTrades(ledgerRs.slice(0, 19), 10000, 5000, 99) === null
        && mcC.ruinRiskFromTrades([], 10000, 5000) === null);

    const nEffDisjoint = jtC.computeNEffective([
        { emittedAt: 0, resolvedAt: 100 },
        { emittedAt: 200, resolvedAt: 300 },
        { emittedAt: 400, resolvedAt: 500 },
    ]);
    const nEffSame = jtC.computeNEffective([
        { emittedAt: 0, resolvedAt: 100 },
        { emittedAt: 0, resolvedAt: 100 },
        { emittedAt: 0, resolvedAt: 100 },
    ]);
    ok('N_eff: disjoint windows keep nEffective == rawN; identical windows collapse to 1',
        nEffDisjoint.rawN === 3 && nEffDisjoint.nEffective === 3
        && nEffSame.rawN === 3 && nEffSame.nEffective === 1);
    const sigWinners = [];
    for (let i = 0; i < 30; i++) sigWinners.push(i % 3 === 0 ? 0.1 : 1);
    const sigStrong = jtC.stationaryBootstrapPValue(sigWinners, { iterations: 500, seed: 5 });
    const sigNoise = [];
    for (let i = 0; i < 30; i++) sigNoise.push((i % 2 === 0 ? 0.4 : -0.4) * (i % 5 === 0 ? 1 : -1));
    const sigWeak = jtC.stationaryBootstrapPValue(sigNoise, { iterations: 500, seed: 6 });
    ok('N_eff: the stationary bootstrap separates a real edge (p < 0.05) from noise (p high)',
        sigStrong.available === true && sigStrong.pValue !== null && sigStrong.pValue < 0.05
        && sigWeak.available === true && (sigWeak.pValue ?? 1) > 0.05,
        `strong=${JSON.stringify(sigStrong)} weak=${JSON.stringify(sigWeak)}`);
    ok('N_eff: under 10 entries the significance test refuses',
        jtC.stationaryBootstrapPValue([1, 2, 3]).available === false);

    const deribitPayload = { result: { data: [[1, 50, 51, 49, 55], [2, 55, 56, 54, 61]] } };
    ok('deribit: the DVOL parser takes the latest index close',
        md.parseDeribitVolIndex(deribitPayload) === 61
        && md.parseDeribitVolIndex({ result: { data: [] } }) === null
        && md.parseDeribitVolIndex(null) === null);
    const deribitGate = md.optionsContextGate('SOLUSDT');
    ok('deribit: the options context is quoted for BTC and ETH only — SOL refuses without a call',
        deribitGate.allowed === false && /BTC and ETH only/.test(deribitGate.reason ?? ''));

    // Overlapping signals, stops and targets in order, and results that are too good for a small sample.
    const overlapHeavy = ss.compositeCandle([
        candle(0, 99, 102, 98, 101),
        candle(60000, 101, 101.6, 98.4, 100.5),
    ], 2, 0.25);
    ok('brooks: overlapRatio > 0.75 sets requiresBothBarsClear and the trigger clears BOTH bars',
        overlapHeavy !== null && overlapHeavy.overlapRatio === 0.8 && overlapHeavy.requiresBothBarsClear === true
        && overlapHeavy.triggerHigh === 102.25 && overlapHeavy.triggerLow === 97.75,
        overlapHeavy && JSON.stringify(overlapHeavy));
    const overlapLight = ss.compositeCandle([
        candle(0, 100, 110, 90, 105),
        candle(60000, 103, 105, 95, 100.5),
    ], 2, 0.25);
    ok('brooks: overlapRatio <= 0.75 leaves the trigger on the second bar alone',
        overlapLight !== null && overlapLight.overlapRatio === 0.5 && overlapLight.requiresBothBarsClear === false
        && overlapLight.triggerHigh === 105.25 && overlapLight.triggerLow === 94.75,
        overlapLight && JSON.stringify(overlapLight));

    const centered = [];
    {
        let a = 99;
        const rnd = () => {
            a = (a + 0x6d2b79f5) | 0;
            let t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        const rets = [];
        for (let i = 0; i < 220; i++) {
            const u1 = Math.max(rnd(), 1e-12);
            rets.push(Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * rnd()) * 0.006);
        }
        const m = rets.reduce((s, x) => s + x, 0) / rets.length;
        let price = 100;
        for (let i = 0; i < 220; i++) {
            price *= Math.exp(rets[i] - m);
            centered.push(candle(i * 3600000, price * 0.999, price * 1.002, price * 0.998, price, 10));
        }
    }
    const symMetric = mcC.simulateFromCandles({ entry: 100, stopLoss: 95, takeProfits: [105], direction: 'Long', numSimulations: 800, maxSteps: 600, seed: 42, candles: centered });
    ok('monte carlo: a ZERO-DRIFT tape lands the symmetric +5%/-5% bracket near 50% (42–58%)',
        symMetric !== null && symMetric.pHitTpBeforeSl >= 42 && symMetric.pHitTpBeforeSl <= 58,
        symMetric && `pHitTpBeforeSl=${symMetric.pHitTpBeforeSl}`);
    const twoToOne = mcC.simulateFromCandles({ entry: 100, stopLoss: 95, takeProfits: [110], direction: 'Long', numSimulations: 800, maxSteps: 600, seed: 42, candles: centered });
    ok('monte carlo: a ZERO-DRIFT tape lands the 2:1 +10%/-5% bracket near 35% (25–40%) with avgWin below the raw TP',
        twoToOne !== null && twoToOne.pHitTpBeforeSl >= 25 && twoToOne.pHitTpBeforeSl <= 40
        && twoToOne.avgWinPercent > 0 && twoToOne.avgWinPercent < 10,
        twoToOne && `pHitTpBeforeSl=${twoToOne.pHitTpBeforeSl} avgWin=${twoToOne.avgWinPercent}`);

    const sigWin20 = [];
    for (let i = 0; i < 20; i++) sigWin20.push(i % 5 < 3 ? 2 : -1);
    const sigThinNeff = jtC.stationaryBootstrapPValue(sigWin20, { seed: 11, nEffective: 6 });
    ok('N_eff: the significance test refuses on nEffective < 10 even with 20 raw entries',
        sigThinNeff.available === false && sigThinNeff.nEffective === 6
        && /sample too thin: nEffective 6 \(need >= 10\) — no significance p-value is quoted/.test(sigThinNeff.reason ?? ''),
        sigThinNeff && sigThinNeff.reason);
    const sigScaled = jtC.stationaryBootstrapPValue(sigWin20, { seed: 11 });
    ok('N_eff: the bootstrap block length scales with the sample (N=20 → 3, never above ⌊N/3⌋)',
        sigScaled.meanBlockLength === 3 && sigScaled.available === true && sigScaled.pValue > 0.0005 && sigScaled.pValue < 0.05,
        sigScaled && `p=${sigScaled.pValue} block=${sigScaled.meanBlockLength}`);

    const ruinPenance = mcC.ruinRiskFromTrades(ledgerRs, 10000, 5000, 99);
    ok('ruin: the ledger bootstrap reports the AR(1) rho (clamped) and the Triple-Penance drawdown',
        ruinPenance !== null && ruinPenance.ar1Rho1 !== null && ruinPenance.ar1Rho1 > -0.95 && ruinPenance.ar1Rho1 < 0.95
        && ruinPenance.triplePenanceMaxDdPct > 0 && ruinPenance.triplePenanceMaxDdPct < 100
        && ruinPenance.triplePenanceTimeUnderwaterTrades > 0,
        ruinPenance && JSON.stringify({ rho: ruinPenance.ar1Rho1, dd: ruinPenance.triplePenanceMaxDdPct, uw: ruinPenance.triplePenanceTimeUnderwaterTrades }));
    const ruinLosers = mcC.ruinRiskFromTrades(ledgerRs.map((_, i) => (i % 5 === 0 ? 1 : -1)), 10000, 5000, 99);
    ok('ruin: a losing ledger has no expected recovery (time underwater null) and still quotes the driftless floor',
        ruinLosers !== null && ruinLosers.triplePenanceTimeUnderwaterTrades === null && ruinLosers.triplePenanceMaxDdPct > 0);

    const hardSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const harnessSrc = hardSrc('src/services/selfMod/promptRevision/types.ts') + hardSrc('src/services/selfMod/promptRevision/measure.ts');
    ok('O-150: the holdout grades on the EFFECTIVE sample (MIN_HOLDOUT_SAMPLE) with rawN and nEffective stored',
        /MIN_HOLDOUT_SAMPLE\s*=\s*6/.test(harnessSrc)
        && /nEffective \?\? 0\) >= MIN_HOLDOUT_SAMPLE/.test(harnessSrc)
        && /uniqueness: computeNEffective\(/.test(harnessSrc)
        && !/MIN_RATE_SAMPLE/.test(harnessSrc));

    // Mixed samples, results that drift, and which version graded a signal.
    const mixedAuditRows = [
        ...Array.from({ length: 6 }, (_, i) => ({
            id: `btc-${i}`,
            outcome: i % 3 === 2 ? 'LOSS' : 'WIN',
            timestamp: new Date(1_700_000_000_000 + i * 3_600_000).toISOString(),
            decidedAt: new Date(1_700_000_000_000 + i * 3_600_000).toISOString(),
            outcomeResolvedAt: new Date(1_700_000_000_000 + i * 3_600_000 + 1_800_000).toISOString(),
            realizedR: i % 3 === 2 ? -1 : 2,
            analysis: { coinName: 'BTCUSDT', direction: 'Long', entryPoints: [{ price: '100' }], stopLoss: '95', takeProfit: [{ price: '110' }] },
        })),
        ...Array.from({ length: 14 }, (_, i) => ({
            id: `eth-${i}`,
            outcome: 'WIN',
            timestamp: new Date(1_700_000_000_000 + (i + 6) * 3_600_000).toISOString(),
            decidedAt: new Date(1_700_000_000_000 + (i + 6) * 3_600_000).toISOString(),
            outcomeResolvedAt: new Date(1_700_000_000_000 + (i + 6) * 3_600_000 + 1_800_000).toISOString(),
            realizedR: 2,
            analysis: { coinName: 'ETHUSDT', direction: 'Short', entryPoints: [{ price: '100' }], stopLoss: '105', takeProfit: [{ price: '90' }] },
        })),
    ];
    const mixedBaseRate = JSON.parse(jtC.runSetupBaseRateTool(mixedAuditRows, { coin: 'BTC', direction: 'Long' }, 1_700_100_000_000));
    ok('setup_base_rate: entry_significance matches sample_uniqueness on mixed 6+14 ledger (entries=6, rawN=6, nEffective=6)',
        mixedBaseRate.values.sample === 6
        && mixedBaseRate.values.sample_uniqueness.rawN === 6
        && mixedBaseRate.values.sample_uniqueness.nEffective === 6
        && mixedBaseRate.values.entry_significance.available === false
        && mixedBaseRate.values.entry_significance.entries === 6,
        JSON.stringify(mixedBaseRate.values));

    const empMd = mcC.monteCarloReport(bootA, undefined, {
        symbol: 'BTCUSDT', direction: 'Long', entry: 100, stopLoss: 95, takeProfits: [110],
        atr: 2, timeframe: '1h', maxSteps: 100, atrSource: 'measured',
    });
    ok('monte carlo: empirical_bootstrap receipt discloses resampled tape drift and never prints neutral initial drift',
        empMd.includes('resampled tape drift') && !empMd.includes('neutral initial drift'),
        empMd);

    const hoAudit = loadModule('src/services/selfMod/promptRevision/measure.ts');
    const overlapParent = {
        id: 'p-ov', promptId: 'analysis.risk_rules', text: 'x', kind: 'stop-swept',
        approvedAt: new Date(1_700_000_000_000).toISOString(), ledgerId: 'l-ov',
        baseline: { hitRate: 0.6, samples: 20 },
        holdout: { fills: 6, won: 1, lost: 5, expired: 0, hitRate: 1 / 6, uniqueness: { rawN: 6, nEffective: 1 } },
        deltaPp: null, status: 'measuring',
    };
    hoAudit.gradeVersion(overlapParent);
    ok('O-150: gradeVersion refuses 6 overlapping fills (nEffective 1 < 6)',
        overlapParent.status === 'measuring' && overlapParent.deltaPp === null);
    const mdsSrc = hardSrc('src/services/analysis/marketData/options.ts');
    ok('deribit: the VRP realized leg is a 30-day daily Yang-Zhang window, labeled in the output',
        /realizedVolWindow/.test(mdsSrc) && /'1d',\s*60/.test(mdsSrc) && /86_400, 30, 32/.test(mdsSrc));
};

// Open risk, the drawdown light and the half-Kelly size, by hand.
const checkRiskState = () => {
    const rk = loadModule('src/services/market/riskStateCore');
    const tradeOf = (id, coin, direction, outcome, realizedR, ts) => ({
        id, analysis: {
            coinName: coin, direction,
            entryPoints: [{ price: '100' }], stopLoss: '99', takeProfit: [{ price: '103' }],
        }, outcome, realizedR, timestamp: ts,
    });
    const openToday = Date.UTC(2026, 10, 5, 12);
    const riskRows = [
        tradeOf('o1', 'BTCUSDT', 'Long', 'PENDING', undefined, new Date(openToday).toISOString()),
        tradeOf('o2', 'BTCUSDT', 'Short', 'PENDING', undefined, new Date(openToday).toISOString()),
        tradeOf('o3', 'ETHUSDT', 'Long', 'PENDING', undefined, new Date(openToday).toISOString()),
    ];
    for (let i = 0; i < 20; i++) riskRows.push(tradeOf(`w${i}`, 'BTCUSDT', 'Long', 'WIN', 1.0, new Date(openToday - (i + 1) * 86_400_000).toISOString()));
    for (let i = 0; i < 5; i++) riskRows.push(tradeOf(`l${i}`, 'BTCUSDT', 'Long', 'LOSS', -1.0, new Date(openToday - (i + 31) * 86_400_000).toISOString()));
    const riskRead = rk.readRiskState(riskRows, openToday);
    ok('risk: open plans group by coin and flag the correlated pair',
        riskRead.open.count === 3 && riskRead.open.correlated === true
        && riskRead.open.byCoin.find(c => c.coin === 'BTC')?.count === 2,
        riskRead && JSON.stringify(riskRead.open.byCoin));
    ok('risk: 20W×1R / 5L×−1R gives winRate 0.8, payoff 1, half-Kelly 30%',
        riskRead.kelly.available === true && Math.abs(riskRead.kelly.winRate - 0.8) < 1e-9
        && Math.abs(riskRead.kelly.fullKelly - 0.6) < 1e-9
        && Math.abs(riskRead.kelly.halfKellyPct - 30) < 1e-9,
        riskRead && JSON.stringify(riskRead.kelly));
    ok('risk: the Kelly ceiling refuses under 20 closed rows, with the reason',
        (() => {
            const thin = rk.readRiskState(riskRows.slice(0, 3 + 10), openToday);
            return thin.kelly.available === false && typeof thin.kelly.reason === 'string';
        })());
    ok('risk: a −2.5R week lights yellow against the declared threshold',
        (() => {
            // Five losses of 0.5R this week: −2.5R, between yellow (−2) and red (−4).
            const lossy = riskRows.map((t, i) => (i >= 3 && i < 8)
                ? tradeOf(t.id, 'BTCUSDT', 'Long', 'LOSS', -0.5, new Date(openToday - i * 3_600_000).toISOString())
                : t);
            const lit = rk.readRiskState(lossy, openToday, { yellowR: -2, redR: -4 });
            return lit.drawdown.weekR === -2.5 && lit.drawdown.light === 'yellow';
        })());
};

// Advice on the size of a trade. It gives reasons and never forbids.
const checkSizeAdvice = () => {
    const ml = loadModule('src/services/market/metaLabelCore');
    const mlBase = {
        plannedRr: 2, breakEvenWinRatePct: 36.7,
        baseRate: { sample: 30, winRate: 0.55, ciLow: 0.38, ciHigh: 0.71 },
        regimeApplies: null, kellyHalfPct: 2.5, openPlans: 1, correlated: false,
        drawdownLight: 'green',
    };
    ok('meta-label: everything green takes at full size, quoting the rate and the ceiling',
        (() => {
            const r = ml.metaLabel(mlBase);
            return r.verdict === 'take' && r.sizeFractionPct === 100
                && r.reasons.some(x => x.includes('base rate 55%'))
                && r.reasons.some(x => x.includes('half-Kelly ceiling 2.5%'));
        })());
    ok('meta-label: a RED drawdown light skips — the declared stop-trading band',
        ml.metaLabel({ ...mlBase, drawdownLight: 'red' }).verdict === 'skip'
        && ml.metaLabel({ ...mlBase, drawdownLight: 'red' }).sizeFractionPct === 0);
    ok('meta-label: the base rate\'s UPPER bound below break-even skips — even optimism cannot pay',
        (() => {
            const r = ml.metaLabel({ ...mlBase, baseRate: { sample: 30, winRate: 0.3, ciLow: 0.2, ciHigh: 0.35 }, breakEvenWinRatePct: 36.7 });
            return r.verdict === 'skip' && r.reasons.some(x => x.includes('UPPER bound'));
        })());
    ok('meta-label: yellow light, correlated exposure, and a thin sample each REDUCE to half',
        ml.metaLabel({ ...mlBase, drawdownLight: 'yellow' }).verdict === 'reduce'
        && ml.metaLabel({ ...mlBase, correlated: true }).verdict === 'reduce'
        && ml.metaLabel({ ...mlBase, baseRate: { ...mlBase.baseRate, sample: 8 } }).verdict === 'reduce'
        && ml.metaLabel({ ...mlBase, regimeApplies: false }).verdict === 'reduce');
    ok('meta-label: reduce is HALF size, never zero — a thin read is not a refusal',
        ml.metaLabel({ ...mlBase, drawdownLight: 'yellow' }).sizeFractionPct === 50);
    ok('meta-label: nothing measurable reads no_data with the honest reason — never a confident take off nothing',
        (() => {
            const r = ml.metaLabel({
                plannedRr: 2, breakEvenWinRatePct: null, baseRate: null, regimeApplies: null,
                kellyHalfPct: null, openPlans: 0, correlated: false, drawdownLight: 'green',
            });
            return r.verdict === 'no_data' && r.sizeFractionPct === null && r.reasons[0].includes('nothing measurable');
        })());
};

module.exports = [checkSimulations, checkRiskState, checkSizeAdvice];
