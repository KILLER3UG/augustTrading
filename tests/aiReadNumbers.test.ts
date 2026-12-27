/** Numbers only the AI reads: they must keep their meaning on cheap coins and use one unit. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { installStorageShim } from './helpers/testEnvironment';
import type { LoggedTrade } from '../src/types/trade';

installStorageShim();
const { calculateFibonacciLevels } = await import('../src/services/analysis/TechnicalAnalysisService');
const { runPlaybookAttributionTool } = await import('../src/services/analysis/journalTools');
const { PLAYBOOK_IDS } = await import('../src/types/playbook');

test('Fibonacci levels stay apart on a coin at one cent', () => {
    const bars = [0.01, 0.0125, 0.015].map((c, i) => ({ time: i, open: c, high: c, low: c, close: c, volume: 1 }));
    const { levels, swingHigh } = calculateFibonacciLevels(bars);
    assert.equal(swingHigh, 0.015);
    assert.equal(levels.find(l => l.ratio === '0.5')?.price, 0.0125);
    assert.equal(new Set(levels.map(l => l.price)).size, levels.length);
});

test('detector results count the trades and give rates in percent, real and simulated alike', () => {
    const trade = (id: number, simulated: boolean) => ({
        id: `t${id}`, timestamp: '2026-12-01T00:00:00Z', outcome: id % 5 === 0 ? 'LOSS' : 'WIN', simulated,
        analysis: { coinName: 'BTC', direction: 'Long', playbookId: PLAYBOOK_IDS[0] },
    }) as unknown as LoggedTrade;
    const trades = Array.from({ length: 20 }, (_, i) => trade(i, i >= 10));
    const out = JSON.parse(runPlaybookAttributionTool(trades));
    assert.match(out.one_line_summary, /^10\/10 closed/);
    assert.equal(out.values.playbooks[0].win_rate, 80);
    assert.equal(out.simulatedView.detectors[0].win_rate, 80);
    assert.ok(out.values.playbooks[0].wilson_95.low > 1);
});
