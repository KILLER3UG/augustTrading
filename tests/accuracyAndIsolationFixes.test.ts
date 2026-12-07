/**
 * accuracyAndIsolationFixes - offline regressions for the six confirmed
 * live accuracy/isolation bugs (B1, B2, B3, A1, A4, A6). No network, no
 * provider keys, no repository writes.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const backing = new Map<string, string>([['last_active_user', 'accuracy-fix-user']]);
const storageShim: Storage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? (backing.get(k) as string) : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
};
const g = globalThis as unknown as Record<string, unknown>;
if (!g.localStorage) g.localStorage = storageShim;
if (!g.sessionStorage) g.sessionStorage = storageShim;
if (!g.window) {
    g.window = {
        localStorage: storageShim,
        setTimeout, clearTimeout, setInterval, clearInterval,
        requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16),
        cancelAnimationFrame: (id: number) => clearTimeout(id),
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true,
    };
}

import { assessSession } from '../src/services/validation/SessionGuardService';
import {
    savePerformanceData, loadPerformanceData, loadRollingWindowData,
    syncFromTradeLog, syncRollingWindowFromTradeLog, syncConfidenceCalibrationFromTradeLog,
} from '../src/services/backtesting/ModelPerformanceService';
import { resolveSignal, SIGNAL_BAR_MS } from '../src/services/signals/signalResolver';
import { kindsForSummary } from '../src/services/selfMod/harnessOptimization';
import { learnedSchemaTraps } from '../src/services/learning/MarketSchemaService';
import { shadowGate } from '../src/services/signals/signalService';
import { calculateADX, calculateRegime } from '../src/services/analysis/TechnicalAnalysisService';
import {
    fetchBTCDominance, getBTCDominanceTrend, generateCorrelationRiskPrompt,
} from '../src/services/analysis/CorrelationRiskService';
import {
    fetchDerivativesData, __futuresRateLimitTestHooks,
} from '../src/services/analysis/MarketDataService';
import { applySemanticFixups, createDefaultTradeAnalysis } from '../src/schemas/tradeAnalysis';
import type { LoggedTrade } from '../src/types/trade';
import { TradeOutcome } from '../src/types/enums';
import { HARNESS_CONTRACT_PROMPT } from '../src/constants/prompts/harnessContract';

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const loss = (id: string, simulated: boolean): LoggedTrade => ({
    id,
    outcome: TradeOutcome.LOSS,
    simulated,
    timestamp: iso(1000),
    decidedAt: iso(1000),
    pnlAmount: -300,
    pnlPercent: -300,
    investmentAmount: 1000,
    modelsUsed: { 'test-provider': 'test-model' },
    analysis: {
        ...createDefaultTradeAnalysis(),
        createdAt: iso(1000),
        confidence: 'Medium',
        coinName: 'BTCUSDT',
        direction: 'Long',
        detectedPatternFamily: 'Family A',
    },
});

describe('B1 - simulated rows never reach live accuracy state', () => {
    it('a paper losing streak leaves the live session guard clear', () => {
        const verdict = assessSession([loss('p1', true), loss('p2', true), loss('p3', true)], 10000);
        assert.equal(verdict.level, 'clear');
        assert.equal(verdict.tradesToday, 0);
        assert.equal(verdict.dayPnlUsd, 0);
        assert.equal(verdict.lossStreak, 0);
        assert.equal(verdict.dailyLossHit, false);
        assert.equal(verdict.tradeCapHit, false);
        assert.equal(verdict.streakPauseActive, false);
    });
    it('the same real losses still trip the guard (not a vacuous filter)', () => {
        const verdict = assessSession([loss('r1', false), loss('r2', false)], 10000);
        assert.equal(verdict.tradesToday, 2);
        assert.equal(verdict.lossStreak, 2);
        assert.equal(verdict.streakPauseActive, true);
    });
    it('all three model sync entry points ignore simulated rows', () => {
        savePerformanceData({});
        for (const key of ['model_performance_data', 'rolling_window_data', 'confidence_calibration']) storageShim.removeItem(key);
        const onlySimulated = [loss('s1', true), loss('s2', true)];
        syncFromTradeLog(onlySimulated as never);
        syncRollingWindowFromTradeLog(onlySimulated as never);
        syncConfidenceCalibrationFromTradeLog(onlySimulated as never);
        assert.equal(Object.keys(loadPerformanceData()).length, 0);
        assert.equal(loadRollingWindowData().entries.length, 0);
        savePerformanceData({});
        syncFromTradeLog([loss('real-1', false)] as never);
        assert.ok(Object.keys(loadPerformanceData()).length > 0);
    });
});

describe('B2 - signed MAE triggers the regime-trap detections', () => {
    it('resolveSignal reports negative maeR and kindsForSummary indicts it', () => {
        const t0 = 1700000000000;
        const bars = [
            { time: t0, open: 100, high: 100.2, low: 99.9, close: 100 },
            { time: t0 + SIGNAL_BAR_MS, open: 100, high: 100.2, low: 98, close: 98.5 },
            { time: t0 + 2 * SIGNAL_BAR_MS, open: 98.5, high: 98.6, low: 98.4, close: 98.5 },
        ];
        const draft = resolveSignal(
            {
                direction: 'long', entry: 100, stop: 99, target: 102,
                emittedAt: t0 + SIGNAL_BAR_MS, expiresAt: t0 + 8 * SIGNAL_BAR_MS,
            },
            bars, [], t0 + 4 * SIGNAL_BAR_MS,
        );
        assert.ok(draft);
        assert.equal(draft.status, 'lost');
        assert.equal(draft.maeR, -1);
        const kinds = kindsForSummary({
            id: 'x', source: 'signal', coin: 'BTCUSDT', direction: 'long',
            sessionKey: '2026-11-29', at: t0, outcomeR: draft.outcomeR, won: false,
            regimeAtEntry: 'ranging', maeR: draft.maeR,
        });
        assert.ok(kinds.includes('regime-trap'));
    });
    it('the market schema writes the range-noise trap from negative maeR', () => {
        const row = (id: string) => ({
            id, outcome: 'LOSS' as const, timestamp: iso(1000),
            analysis: { coinName: 'BTCUSDT', direction: 'Long' },
            resolutionRecord: { regimeAtEntry: 'ranging', maeR: -1.1 },
        });
        const traps = learnedSchemaTraps('BTC', [row('g1') as never, row('g2') as never]);
        assert.ok(traps.some(t => /range\/compression/.test(t.line)));
    });
});

describe('B3 - shadowGate sends real history to the programmatic gate', () => {
    it('the second fetchGateInputData argument contains only real rows', async () => {
        let seen: any = null;
        await shadowGate(
            {
                id: 'sig-b3', coin: 'BTCUSDT', direction: 'long',
                entry: 100, stop: 99, target: 102,
                emittedAt: Date.now(), expiresAt: Date.now() + 60 * 60_000,
            } as never,
            'accuracy-fix-user',
            {
                history: [loss('real-loss', false), loss('paper-loss', true)] as never,
                fetchInput: async (symbol, history) => {
                    seen = { symbol, history: [...history] };
                    return null;
                },
            },
        );
        assert.ok(seen);
        assert.equal(seen.symbol, 'BTCUSDT');
        assert.deepEqual((seen.history as Array<{ id: string }>).map(t => t.id), ['real-loss']);
    });
});

describe('A1 - unavailable measurements, never neutral fabrications', () => {
    it('a three-candle tape has no ADX and no regime', () => {
        const three = [1, 2, 3].map(i => ({ time: i, open: 100, high: 101, low: 99, close: 100, volume: 1 }));
        assert.deepEqual(calculateADX(three), {
            adx: null, plusDI: null, minusDI: null, unavailable: true,
        });
        const regime = calculateRegime(three);
        assert.equal(regime.adx, null);
        assert.equal(regime.regime, 'unavailable');
        assert.equal(regime.unavailable, true);
    });
    it('failed dominance calls return null / unavailable and the prompt says so', async () => {
        const original = globalThis.fetch;
        globalThis.fetch = (async () => { throw new Error('offline'); }) as never;
        try {
            assert.equal(await fetchBTCDominance(), null);
            assert.equal(await getBTCDominanceTrend(), 'unavailable');
            const prompt = generateCorrelationRiskPrompt({
                btcDominance: null,
                btcDominanceTrend: 'unavailable',
                btcAtMajorLevel: false,
                btcLevelType: 'none',
                btcLevelPrice: null,
                correlationRiskScore: 0,
                warnings: [],
            });
            assert.match(prompt, /BTC Dominance:.*unavailable/);
            assert.doesNotMatch(prompt, /50\.0%/);
        } finally {
            globalThis.fetch = original;
        }
    });
    it('failed derivatives calls return null OI and unavailable ratios', async () => {
        __futuresRateLimitTestHooks.setFetchImpl((async () => { throw new Error('offline'); }) as never);
        try {
            const d = await fetchDerivativesData('SOLUSDT');
            assert.equal(d.openInterest, null);
            assert.equal(d.openInterestValue, null);
            assert.equal(d.longShortRatio.ratio, null);
            assert.equal(d.longShortRatio.sentiment, 'unavailable');
            assert.equal(d.takerBuySell.ratio, null);
            assert.equal(d.overallSentiment, 'unavailable');
            assert.equal(d.available, false);
            assert.equal(d.unavailableReason, 'fetch_failed');
        } finally {
            __futuresRateLimitTestHooks.reset();
        }
    });
});

describe('A4 - one confidence ladder', () => {
    it('applySemanticFixups uses the harness contract thresholds', () => {
        const base: any = createDefaultTradeAnalysis();
        const at = (probability: number) => applySemanticFixups({
            ...base, probability, confidence: 'Medium', direction: 'Long',
            strategy: 'x', entryPoints: [{ price: '100', description: 'test entry' }], stopLoss: '99',
            takeProfit: [{ price: '102', percentage: '2', originalPercentage: '2' }],
        });
        assert.equal(at(72).confidence, 'High');
        assert.equal(at(58).confidence, 'Medium');
        assert.equal(at(45).confidence, 'Low');
        assert.match(HARNESS_CONTRACT_PROMPT, /\*\*High\*\* ≥ 70/);
        assert.match(HARNESS_CONTRACT_PROMPT, /\*\*Medium\*\* 55–69/);
    });
});

describe('A6 - the reachable skill pen is named in repair copy and docs', () => {
    it('skill_view points at skill_manage, not the retired skill_write alias', () => {
        // The desk executor is split across DeskToolsService.ts + deskTools/**;
        // scan the set, not one file, so a move cannot make this vacuous.
        const deskDir = 'src/services/analysis/deskTools';
        const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
            e.isDirectory() ? walk(`${dir}/${e.name}`) : e.name.endsWith('.ts') ? [`${dir}/${e.name}`] : []);
        const source = [
            readFileSync('src/services/analysis/DeskToolsService.ts', 'utf8'),
            ...walk(deskDir).map(f => readFileSync(f, 'utf8')),
        ].join('\n');
        assert.match(source, /Repair it with skill_manage \(action: patch\)/);
        assert.doesNotMatch(source, /Repair it with skill_write/);
        const agents = readFileSync('AGENTS.md', 'utf8');
        assert.match(agents, /reachable `skill_manage` tool/);
        assert.match(agents, /silently retired legacy alias/);
    });
});
