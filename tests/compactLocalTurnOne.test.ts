/**
 * compactLocalTurnOne.test.ts — the compact_local Turn-1 SWAP and the two new
 * deterministic sensor checks (verified 1H traps, stale candle feed).
 *
 * Pins: compact_local offers the per-setup reads on Turn 1 without growing
 * the set; swapped-out tools stay loadable; MCP trap/news tools are promoted
 * ONLY when a connected server offers them; standard/reasoning keep the
 * default set. The trap rules carry the pre-registered thresholds.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { installStorageShim, installWindowShim } from './helpers/testEnvironment';

installStorageShim();
installWindowShim();

const desk = await import('../src/services/analysis/DeskToolsService');
const sensor = await import('../src/services/trade/proposalConflictSensorCore');
const { rsi } = await import('../src/services/trade/regime');

test('compact_local Turn 1 is a swap: per-setup reads in, rare tools out, smaller than the default', () => {
    const compact = desk.initialDeskToolNamesFor('compact_local');
    for (const name of ['get_all_timeframes', 'get_derivatives', 'get_indicators', 'trade_math', 'get_market_packet']) {
        assert.ok(compact.includes(name), `${name} on compact_local Turn 1`);
    }
    for (const name of ['find_best_setups', 'paper_order', 'paper_account', 'update_plan', 'memory_update']) {
        assert.equal(compact.includes(name), false, `${name} deferred on compact_local`);
    }
    assert.ok(compact.length < desk.INITIAL_DESK_TOOL_NAMES.length, 'compact set is smaller than the default');
    const real = desk.DESK_TOOL_DEFINITIONS.map(d => d.function.name);
    for (const name of compact) assert.ok(real.includes(name), `${name} is a real desk tool`);
    assert.equal(new Set(compact).size, compact.length, 'no duplicates');
    // The compact kernel routes to these by name; they must be callable on Turn 1.
    for (const name of ['session_search', 'memory', 'skill_manage']) assert.ok(compact.includes(name), name);
});

test('the default profiles keep the default Turn-1 sets', () => {
    assert.equal(desk.initialDeskToolNamesFor('standard'), desk.INITIAL_DESK_TOOL_NAMES);
    assert.equal(desk.initialDeskToolNamesFor('reasoning'), desk.INITIAL_DESK_TOOL_NAMES);
    assert.equal(desk.initialDeskToolNamesFor(undefined), desk.INITIAL_DESK_TOOL_NAMES);
    assert.equal(desk.initialChartActionNamesFor('standard'), desk.INITIAL_CHART_ACTION_NAMES);
});

test('compact_local: swapped-out tools stay loadable, swapped-in tools leave the catalogue', () => {
    const compact = desk.initialDeskToolNamesFor('compact_local');
    const loadable = desk.loadableDeskToolNamesFor(true, 'all', false, [], compact);
    for (const name of ['find_best_setups', 'paper_order', 'update_plan', 'skill_view']) assert.ok(loadable.includes(name), name);
    for (const name of compact) assert.equal(loadable.includes(name), false, name);
    // The default call is unchanged.
    const defaultLoadable = desk.loadableDeskToolNamesFor(true, 'all');
    assert.ok(defaultLoadable.includes('get_derivatives'));
    assert.equal(defaultLoadable.includes('paper_order'), false);
});

test('MCP trap/news tools are promoted on compact_local only, and only when a server offers them', () => {
    const offered = ['mcp__agentic_trading__symbol_traps_and_news', 'mcp__agentic_trading__macro_news_brief', 'mcp__other__web_fetch'];
    assert.deepEqual(desk.turnOneMcpToolNamesFor('compact_local', offered), offered.slice(0, 2));
    assert.deepEqual(desk.turnOneMcpToolNamesFor('standard', offered), []);
    assert.deepEqual(desk.turnOneMcpToolNamesFor('compact_local', ['mcp__other__web_fetch']), []);
    assert.deepEqual(desk.turnOneMcpToolNamesFor('compact_local', []), []);
    // A promoted name is not also loadable.
    const promoted = desk.turnOneMcpToolNamesFor('compact_local', offered);
    const loadable = desk.loadableDeskToolNamesFor(true, 'all', false, offered, [...desk.initialDeskToolNamesFor('compact_local'), ...promoted]);
    assert.equal(loadable.includes(promoted[0]), false);
    assert.ok(loadable.includes('mcp__other__web_fetch'));
});

test('compact_local Turn-1 schema count stays <= 20 even with both MCP tools', () => {
    const desks = desk.initialDeskToolNamesFor('compact_local').length;
    const charts = [...desk.initialChartActionNamesFor('compact_local')].filter(n => n !== 'inspect_chart_image').length;
    const total = desks + charts + 1 /* load_tools */ + desk.COMPACT_LOCAL_TURN1_MCP_TOOL_SLUGS.length;
    assert.ok(total <= 20, `compact_local Turn 1 = ${total}`);
});

const base = { symbol: 'SOLUSDT', entry: 100, stopLoss: 98, takeProfits: [104] } as const;

test('verified trap: fading a 1H RSI or 7-day range extreme is flagged, with-trend sides are not', () => {
    const longOversold = sensor.evaluateProposalConflicts({ ...base, direction: 'Long', rsi1h: 25 });
    assert.deepEqual(longOversold.flags.map(f => f.id), ['verified_trap_conflict']);
    assert.equal(longOversold.flags[0].severity, 'high');
    const shortOverbought = sensor.evaluateProposalConflicts({ ...base, direction: 'Short', entry: 100, stopLoss: 102, takeProfits: [96], rsi1h: 75 });
    assert.deepEqual(shortOverbought.flags.map(f => f.id), ['verified_trap_conflict']);
    // RSI 25 on a SHORT is not a fade.
    assert.equal(sensor.evaluateProposalConflicts({ ...base, direction: 'Short', stopLoss: 102, takeProfits: [96], rsi1h: 25 }).flagCount, 0);
    // Range edges: thresholds are the pre-registered 10%.
    assert.equal(sensor.evaluateProposalConflicts({ ...base, direction: 'Long', pos7dRange: 0.05 }).flags[0]?.id, 'verified_trap_conflict');
    assert.equal(sensor.evaluateProposalConflicts({ ...base, direction: 'Long', pos7dRange: 0.10 }).flagCount, 0);
    assert.equal(sensor.evaluateProposalConflicts({ ...base, direction: 'Short', stopLoss: 102, takeProfits: [96], pos7dRange: 0.95 }).flags[0]?.id, 'verified_trap_conflict');
    // Both hits fold into ONE flag (one trap family), so the adversary trigger is not double-counted.
    const both = sensor.evaluateProposalConflicts({ ...base, direction: 'Long', rsi1h: 20, pos7dRange: 0.02 });
    assert.equal(both.flagCount, 1);
    // Not measured = no flag.
    assert.equal(sensor.evaluateProposalConflicts({ ...base, direction: 'Long', rsi1h: null, pos7dRange: null }).flagCount, 0);
});

test('stale evidence: two missed closes warn, six are high, a fresh feed is clear', () => {
    const at = (lag: number | null) => sensor.evaluateProposalConflicts({ ...base, direction: 'Long', candleFeedLagBars: lag });
    assert.equal(at(0).flagCount, 0);
    assert.equal(at(1).flagCount, 0);
    assert.equal(at(2).flags[0]?.severity, 'warn');
    assert.equal(at(6).flags[0]?.severity, 'high');
    assert.equal(at(null).flagCount, 0);
    const m15 = 15 * 60_000;
    const now = 1_000 * m15;
    assert.equal(sensor.candleFeedLagBars(now - m15, m15, now), 0, 'the bar that just closed');
    assert.equal(sensor.candleFeedLagBars(now - 4 * m15, m15, now), 3);
    assert.equal(sensor.candleFeedLagBars(null, m15, now), null);
});

test('technicalTrapInputs reads RSI from the canonical Wilder series and the 7-day position from 168 bars', () => {
    const rising = Array.from({ length: 200 }, (_, i) => ({ high: 101 + i, low: 99 + i, close: 100 + i }));
    const read = sensor.technicalTrapInputs(rising, closes => rsi(closes, 14));
    assert.ok(read.rsi1h !== null && read.rsi1h > 70, `rsi ${read.rsi1h}`);
    assert.ok(read.pos7dRange !== null && read.pos7dRange > 0.9, `pos ${read.pos7dRange}`);
    const short = sensor.technicalTrapInputs(rising.slice(0, 40), closes => rsi(closes, 14));
    assert.equal(short.pos7dRange, null, 'needs a full week for the range');
    assert.deepEqual(sensor.technicalTrapInputs(rising.slice(0, 10), () => 50), { rsi1h: null, pos7dRange: null });
});

test('trade_math checks: wide stop, fee-negative scalp and noise stop are flagged from the existing cost model', async () => {
    const { computeTradeMath, WIDE_STOP_PCT } = await import('../src/services/market/tradeMathCore');
    const flat = Array.from({ length: 40 }, (_, i) => ({ time: i * 900_000, open: 100, high: 101, low: 99, close: 100, volume: 1 }));
    const wide = computeTradeMath({ direction: 'Long', entry: 100, stopLoss: 97, takeProfits: [106] }, flat)!;
    assert.equal(wide.checks.wideStop, true);
    assert.equal(wide.checks.stopPct, 3);
    assert.equal(WIDE_STOP_PCT, 2);
    // A 0.1% stop with a 0.1% target: the taker round trip eats it.
    const scalp = computeTradeMath({ direction: 'Long', entry: 100, stopLoss: 99.9, takeProfits: [100.1] }, flat)!;
    assert.equal(scalp.checks.feeNegative, true);
    assert.ok(scalp.checks.costShareOfReward !== null && scalp.checks.costShareOfReward >= 1);
    assert.equal(scalp.checks.noiseStop, true, '0.1 vs ~2 ATR');
    const clean = computeTradeMath({ direction: 'Long', entry: 100, stopLoss: 98.5, takeProfits: [104] }, flat)!;
    assert.deepEqual([clean.checks.wideStop, clean.checks.feeNegative, clean.checks.noiseStop], [false, false, false]);
    // Inverted plans quote no fee share.
    const inv = computeTradeMath({ direction: 'Long', entry: 100, stopLoss: 102, takeProfits: [98] }, flat)!;
    assert.equal(inv.checks.costShareOfReward, null);
    assert.equal(inv.checks.feeNegative, false);
});
