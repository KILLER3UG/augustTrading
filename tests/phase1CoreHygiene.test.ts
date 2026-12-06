/**
 * Phase 1 core hygiene — offline regressions for the three converged seams:
 * CVD/ADX onto the market cores, the cross-store memory overlap report, the
 * shared proposal-store lifecycle, and the static localStorage backup audit.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const backing = new Map<string, string>();
const storage: Storage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => backing.get(k) ?? null,
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
};
const g = globalThis as unknown as Record<string, unknown>;
if (!g.localStorage) g.localStorage = storage;
if (!g.sessionStorage) g.sessionStorage = storage;

import { calculateADX, calculateAdvancedVolume } from '../src/services/analysis/TechnicalAnalysisService';
import { deltaSeries } from '../src/services/market/orderFlowCore';
import { adxRead } from '../src/services/market/regimeCore';
import { findCrossStoreMemoryDuplicates } from '../src/services/learning/memoryCrossCheckCore';
import { createPendingDecisionStore, createRevertWindowStore } from '../src/services/trade/proposalStoreFactory';
import { TradeOutcome } from '../src/types/enums';
import {
    __clearSettlementCorrectionsForTests,
    confirmSettlementCorrection,
    pendingSettlementCorrection,
    proposeSettlementCorrection,
    settlementCorrectionStateOf,
} from '../src/services/trade/settlementCorrection';
import {
    __clearRiskChangesForTests,
    confirmRiskChange,
    markRiskRevertWindow,
    pendingRiskChange,
    proposeRiskChange,
    riskChangeStateOf,
    riskRevertOf,
} from '../src/services/trade/riskChangeProposal';
import { getHarnessSettings } from '../src/utils/harnessSettings';
import {
    EPHEMERAL_LOCAL_STORAGE_KEYS,
    RAW_LOCAL_STORAGE_PREFIXES,
} from '../src/services/infrastructure/ExportService';
import { PREF_KEYS } from '../src/services/infrastructure/PreferencesService';
import {
    auditLocalStorageKeys,
    type LocalStorageKeySource,
} from '../src/services/infrastructure/localStorageKeyAuditCore';

const TS = Date.parse('2026-12-01T00:00:00.000Z');
const candle = (
    i: number,
    close: number,
    opts: { volume?: number; takerBuyVolume?: number } = {},
) => ({
    time: TS + i * 3_600_000,
    open: close - 0.4,
    high: close + 1,
    low: close - 1,
    close,
    volume: opts.volume ?? 1_000,
    ...(opts.takerBuyVolume !== undefined ? { takerBuyVolume: opts.takerBuyVolume } : {}),
});

describe('Phase 1 — CVD and ADX converge on the market cores', () => {
    it('CVD is orderFlowCore.deltaSeries (taker-buy, not close-position geometry)', () => {
        const candles = Array.from({ length: 30 }, (_, i) => candle(i, 100 + i, { volume: 1_000, takerBuyVolume: 600 }));
        const canonical = deltaSeries(candles);
        assert.ok(canonical);
        assert.equal(calculateAdvancedVolume(candles).cvd, Math.round(canonical.cvd));
        assert.equal(calculateAdvancedVolume(candles).cvdTrend, 'buyers_control');
    });

    it('a tape without taker-buy has no measured CVD and reads neutral, not invented', () => {
        const candles = Array.from({ length: 30 }, (_, i) => candle(i, 100 + i));
        assert.equal(deltaSeries(candles), null);
        assert.equal(calculateAdvancedVolume(candles).cvd, 0);
        assert.equal(calculateAdvancedVolume(candles).cvdTrend, 'balanced');
    });

    it('ADX reads the same Wilder arithmetic as regimeCore.adxRead', () => {
        const candles = Array.from({ length: 40 }, (_, i) => candle(i, 100 + i * 1.5));
        const canonical = adxRead(candles);
        assert.ok(canonical);
        const read = calculateADX(candles);
        assert.equal(read.unavailable, undefined);
        assert.equal(read.adx, Math.round(canonical.adx * 10) / 10);
        assert.equal(read.plusDI, Math.round(canonical.plusDI * 10) / 10);
        assert.equal(read.minusDI, Math.round(canonical.minusDI * 10) / 10);
    });

    it('the 2×period floor is preserved: 28 candles measure, 27 do not', () => {
        const enough = Array.from({ length: 28 }, (_, i) => candle(i, 100 + i));
        assert.ok(adxRead(enough));
        assert.equal(calculateADX(enough).unavailable, undefined);
        const short = Array.from({ length: 27 }, (_, i) => candle(i, 100 + i));
        assert.equal(adxRead(short), null);
        assert.deepEqual(calculateADX(short), {
            adx: null, plusDI: null, minusDI: null, unavailable: true,
        });
    });
});

describe('Phase 1 — cross-store memory overlap is reported, never evicted', () => {
    it('finds a fact repeated in a curated bullet and ignores an unrelated fact', () => {
        const facts = [
            {
                slug: 'risk-per-trade',
                title: 'Risk per trade',
                description: 'Risk 1% per trade',
                body: 'Never risk more than 1% on a trade; size from the stop distance.',
            },
            {
                slug: 'home-city',
                title: 'Home city',
                description: 'The trader lives in Manila',
                body: 'Prefers the morning session from Manila.',
            },
        ];
        const curated = '- Risk 1% per trade; never risk more than 1% on any trade.';
        const found = findCrossStoreMemoryDuplicates(facts, curated);
        assert.equal(found.length, 1);
        assert.equal(found[0].factSlug, 'risk-per-trade');
        assert.ok(found[0].containment >= 0.6);
        assert.ok(found[0].sharedWords.length >= 3);
    });

    it('an empty or unrelated curated file reports nothing', () => {
        const facts = [{ slug: 'risk-per-trade', description: 'Risk 1% per trade', body: 'Never more than 1%.' }];
        assert.deepEqual(findCrossStoreMemoryDuplicates(facts, ''), []);
        assert.deepEqual(findCrossStoreMemoryDuplicates(facts, '- The weather is warm today and the sea is calm.'), []);
    });
});

describe('Phase 1 — one proposal-store lifecycle across the refactored stores', () => {
    it('the factory stages, decides and evicts the oldest slot at its cap', () => {
        const store = createPendingDecisionStore<string, { id: string }, 'confirmed' | 'dismissed'>(2);
        store.stage('a', { id: 'a1' });
        store.stage('b', { id: 'b1' });
        store.stage('c', { id: 'c1' });
        assert.equal(store.pending('a'), undefined);
        assert.equal(store.pending('c')?.id, 'c1');
        assert.equal(store.take('c')?.id, 'c1');
        store.decide('c1', 'confirmed');
        assert.equal(store.state('c1'), 'confirmed');
    });

    it('the revert window expires rather than offering an undo forever', () => {
        const windows = createRevertWindowStore<{ previousValue: string }>();
        windows.open('p1', { previousValue: 'old' }, 1_000, 0);
        assert.deepEqual(windows.read('p1', 500), { previousValue: 'old', msLeft: 500 });
        assert.equal(windows.read('p1', 1_000), undefined);
        assert.equal(windows.read('p1', 1_001), undefined);
    });

    it('the settlement card still proposes, confirms and records the decision', () => {
        __clearSettlementCorrectionsForTests();
        const checked = proposeSettlementCorrection({
            tradeId: 'trade-1',
            outcome: TradeOutcome.WIN,
            reason: 'the tape closed above the target',
        });
        assert.equal(checked.ok, true);
        assert.equal(pendingSettlementCorrection('trade-1')?.tradeId, 'trade-1');
        assert.equal(confirmSettlementCorrection('trade-1'), true);
        assert.equal(pendingSettlementCorrection('trade-1'), undefined);
        assert.equal(settlementCorrectionStateOf('trade-1'), 'confirmed');
        __clearSettlementCorrectionsForTests();
    });

    it('the risk card still offers its 60s revert payload', () => {
        __clearRiskChangesForTests();
        const before = getHarnessSettings().riskPercent;
        const checked = proposeRiskChange({ target: 'riskPercent', value: before + 0.5, reason: 'a tighter test' });
        assert.equal(checked.ok, true);
        if (!checked.ok) return;
        const id = checked.proposal.id;
        assert.equal(pendingRiskChange('riskPercent')?.id, id);
        assert.equal(confirmRiskChange('riskPercent', id)?.id, id);
        assert.equal(riskChangeStateOf(id), 'confirmed');
        markRiskRevertWindow(id, before, 1_000);
        assert.deepEqual(riskRevertOf(id, 1_500), { previousValue: before, msLeft: 59_500 });
        assert.equal(riskRevertOf(id, 61_000), undefined);
        __clearRiskChangesForTests();
    });
});

describe('Phase 1 — localStorage writers are covered or ephemeral', () => {
    it('every raw setItem key is backed up or explicitly ephemeral', () => {
        const root = path.resolve(import.meta.dirname, '..');
        const src = path.join(root, 'src');
        const files: LocalStorageKeySource[] = [];
        const walk = (dir: string): void => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const abs = path.join(dir, entry.name);
                if (entry.isDirectory()) walk(abs);
                else if (/\.(ts|tsx)$/.test(entry.name)) {
                    files.push({
                        path: path.relative(root, abs).replace(/\\/g, '/'),
                        text: fs.readFileSync(abs, 'utf8'),
                    });
                }
            }
        };
        walk(src);
        const result = auditLocalStorageKeys(files, {
            coveredPrefixes: [...RAW_LOCAL_STORAGE_PREFIXES, ...Object.values(PREF_KEYS)],
            ephemeralKeys: EPHEMERAL_LOCAL_STORAGE_KEYS,
            prefKeys: PREF_KEYS,
            skipPaths: [
                'src/services/infrastructure/storeBackend.ts',
                'src/services/infrastructure/StorageService.ts',
                'src/services/infrastructure/ExportService.ts',
                'src/services/infrastructure/localStorageKeyAuditCore.ts',
                'src/services/learning/candidateRuleLoop.ts',
                'src/hooks/useColumnResize.ts',
                'src/services/agents/agentRoster.ts',
            ],
        });
        assert.ok(result.findings.length > 20);
        assert.deepEqual(result.unresolved, []);
        assert.deepEqual(result.uncovered, []);
    });
});
