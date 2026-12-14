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
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

installStorageShim();
installWindowShim();
installDocumentShim();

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
    // Inverted plans suppress wideStop, noiseStop, feeNegative and costShareOfReward.
    const inv = computeTradeMath({ direction: 'Long', entry: 100, stopLoss: 105, takeProfits: [98] }, flat)!;
    assert.equal(inv.gross.inverted, true);
    assert.equal(inv.checks.costShareOfReward, null);
    assert.equal(inv.checks.feeNegative, false);
    assert.equal(inv.checks.wideStop, false);
    assert.equal(inv.checks.noiseStop, false);

    const invNoise = computeTradeMath({ direction: 'Long', entry: 100, stopLoss: 100.1, takeProfits: [99.5] }, flat)!;
    assert.equal(invNoise.gross.inverted, true);
    assert.equal(invNoise.checks.noiseStop, false);
    assert.equal(invNoise.checks.wideStop, false);
    assert.equal(invNoise.checks.feeNegative, false);
});

test('runPresentTrade flags 1H verified traps, stale 15m/1H feeds, and handles empty feeds cleanly', async () => {
    const { runPresentTrade } = await import('../src/services/trade/presentTradeTool');
    const m15 = 15 * 60_000;
    const h1 = 60 * 60_000;
    const now = 2_000 * h1;

    const makeFresh15m = (lagBars = 0) => Array.from({ length: 30 }, (_, i) => ({
        time: now - (30 - i + lagBars) * m15,
        open: 100, high: 101, low: 99, close: 100, volume: 10,
    }));
    const makeFalling1h = (lagBars = 0) => Array.from({ length: 180 }, (_, i) => ({
        time: now - (180 - i + lagBars) * h1,
        open: 300 - i, high: 301 - i, low: 299 - i, close: 300 - i, volume: 10,
    }));
    const makeFlat1h = (lagBars = 0) => Array.from({ length: 180 }, (_, i) => ({
        time: now - (180 - i + lagBars) * h1,
        open: 100, high: 101, low: 99, close: 100, volume: 10,
    }));

    const callLong = (deps: Parameters<typeof runPresentTrade>[2]) => {
        let captured: import('../src/services/trade/proposedTrade').TradeProposal | null = null;
        return runPresentTrade(
            {
                call: {
                    id: 'tc-1',
                    name: 'present_trade',
                    arguments: {
                        symbol: 'SOLUSDT',
                        direction: 'Long',
                        entry: 100,
                        stopLoss: 98.5,
                        takeProfits: [104],
                        confidence: 'Medium',
                        rationale: 'Clean structure test',
                        invalidation: 'Close below 98.5',
                    },
                },
                symbol: 'SOLUSDT',
                trades: [],
                drawnPrice: null,
                crossCanvas: false,
                watchable: false,
                canvasNote: '',
            },
            { setProposal: p => { captured = p; } },
            {
                getAccount: async () => ({ equityUsd: 10_000, riskPercent: 1, leverage: 5 }),
                getFunding: async () => null,
                nowMs: () => now,
                ...deps,
            },
        ).then(res => ({ res, captured: captured! }));
    };

    // 1. Fresh 15m + fresh falling 1H trap candles -> verified_trap_conflict (high), no stale flag.
    const trapRun = await callLong({
        getCandles: async () => makeFresh15m(0),
        getTrapCandles: async () => makeFalling1h(0),
    });
    assert.equal(trapRun.res.ok, true);
    assert.deepEqual(trapRun.captured.conflictFlags?.map(f => f.id), ['verified_trap_conflict']);

    // 2. Stale 15m feed + fresh 1H trap candles -> stale_evidence_conflict (warn).
    const stale15m = await callLong({
        getCandles: async () => makeFresh15m(3),
        getTrapCandles: async () => makeFlat1h(0),
    });
    assert.equal(stale15m.res.ok, true);
    assert.deepEqual(stale15m.captured.conflictFlags?.map(f => f.id), ['stale_evidence_conflict']);
    assert.equal(stale15m.captured.conflictFlags?.[0]?.severity, 'warn');

    // 3. Empty 15m feed (timed out) + stale 1H trap candles -> 1H stale advisory flag still fires!
    const stale1hOnly = await callLong({
        getCandles: async () => [],
        getTrapCandles: async () => makeFlat1h(6),
    });
    assert.equal(stale1hOnly.res.ok, true);
    assert.deepEqual(stale1hOnly.captured.conflictFlags?.map(f => f.id), ['stale_evidence_conflict']);
    assert.equal(stale1hOnly.captured.conflictFlags?.[0]?.severity, 'high');
    assert.match(stale1hOnly.captured.conflictFlags?.[0]?.label ?? '', /1H trap candle feed is stale/);

    // 4. Both 15m and 1H stale fold into ONE flag (never double-counted).
    const bothStale = await callLong({
        getCandles: async () => makeFresh15m(2),
        getTrapCandles: async () => makeFlat1h(6),
    });
    assert.equal(bothStale.captured.conflictFlags?.length, 1);
    assert.equal(bothStale.captured.conflictFlags?.[0]?.id, 'stale_evidence_conflict');
    assert.equal(bothStale.captured.conflictFlags?.[0]?.severity, 'high');

    // 5. Missing/empty candle arrays degrade cleanly with zero stale or trap flags.
    const emptyFeeds = await callLong({
        getCandles: async () => [],
        getTrapCandles: async () => [],
    });
    assert.equal(emptyFeeds.res.ok, true);
    assert.equal(emptyFeeds.captured.conflictFlags?.length, 0);
});

test('narrow seat with canLoadTools=false retains allowed MCP tools (including Turn-1 MCP tools)', async () => {
    const mcpDefs: import('../src/services/analysis/DeskToolsService').DeskToolDefinition[] = [
        {
            type: 'function',
            function: {
                name: 'mcp__agentic_trading__symbol_traps_and_news',
                description: 'Trap and news check',
                parameters: { type: 'object', properties: { symbol: { type: 'string' } }, required: ['symbol'] },
            },
        },
        {
            type: 'function',
            function: {
                name: 'mcp__agentic_trading__macro_news_brief',
                description: 'Macro brief',
                parameters: { type: 'object', properties: {} },
            },
        },
    ];

    const config: Parameters<typeof desk.runDeskToolLoop>[0]['config'] = {
        id: 'local-k2',
        name: 'K2 Local',
        baseUrl: 'http://127.0.0.1:8091/v1',
        apiKey: '',
        selectedModel: 'k2-horizon',
        models: [],
        isEnabled: true,
        isBuiltIn: false,
        apiFormat: 'chat_completions',
    };

    // allowedTools = undefined -> seatAllowsMcp === true, loadableDeskToolNames === [] (canLoadTools === false).
    let seenWhenAllowed: string[] = [];
    await desk.runDeskToolLoop({
        config,
        messages: [{ role: 'user', content: 'Check SOLUSDT' }],
        nativeTools: true,
        allowedTools: undefined,
        mcpToolDefs: mcpDefs,
        sendTurn: async (_cfg, _msgs, opts) => {
            seenWhenAllowed = (opts?.tools ?? []).map(t => t.function.name);
            return { text: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop', truncated: false };
        },
    });
    assert.ok(seenWhenAllowed.includes('mcp__agentic_trading__symbol_traps_and_news'));
    assert.ok(seenWhenAllowed.includes('mcp__agentic_trading__macro_news_brief'));

    // Restricted allow-list -> seatAllowsMcp === false -> MCP tools must stay blocked.
    let seenWhenRestricted: string[] = [];
    await desk.runDeskToolLoop({
        config,
        messages: [{ role: 'user', content: 'Check SOLUSDT' }],
        nativeTools: true,
        allowedTools: ['get_market_packet'],
        mcpToolDefs: mcpDefs,
        sendTurn: async (_cfg, _msgs, opts) => {
            seenWhenRestricted = (opts?.tools ?? []).map(t => t.function.name);
            return { text: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop', truncated: false };
        },
    });
    assert.equal(seenWhenRestricted.some(n => n.startsWith('mcp__')), false);
    assert.deepEqual(seenWhenRestricted, ['get_market_packet']);
});

test('export-compact-local-schemas matches live withDeskToolsSystemPrompt and includes all 8 deferred chart tools', async () => {
    const { buildCompactLocalSchemaExport } = await import('../scripts/export-compact-local-schemas');
    const { buildTradeChatSystemPrompt } = await import('../src/constants/prompts/tradingKernel');

    const exported = await buildCompactLocalSchemaExport('testsha');
    const deskInitial = desk.initialDeskToolNamesFor('compact_local');
    const chartInitial = desk.initialChartActionNamesFor('compact_local');
    const nonVisionCharts = desk.CHART_ACTION_TOOL_DEFS.filter(d => d.function.name !== 'inspect_chart_image');

    const loadableDeskNames = desk.loadableDeskToolNamesFor(true, 'all', false, [], deskInitial);
    const loadableChartNames = nonVisionCharts.map(d => d.function.name).filter(n => !chartInitial.has(n));
    const expectedOffered = [
        ...desk.DESK_TOOL_DEFINITIONS.map(d => d.function.name),
        ...nonVisionCharts.map(d => d.function.name),
    ];
    const expectedCatalogue = desk.buildDeskToolCatalogue([...loadableDeskNames, ...loadableChartNames]);
    const expectedMsgs = desk.withDeskToolsSystemPrompt(
        [{ role: 'system', content: buildTradeChatSystemPrompt('compact_local') }] as never,
        true,
        expectedOffered,
        expectedCatalogue,
    ) as Array<{ role: string; content: string }>;
    const expectedPrompt = expectedMsgs.filter(m => m.role === 'system').map(m => m.content).join('\n\n');

    assert.equal(exported.systemPrompt, expectedPrompt);

    // Mandate parity checks when offered = allToolNames (clauses previously dropped when offered was turnOne-only).
    const mandateOnly = desk.withDeskToolsSystemPrompt(
        [{ role: 'system', content: 'Base prompt.' }] as never,
        true,
        expectedOffered,
        expectedCatalogue,
    ) as Array<{ role: string; content: string }>;
    const mandateText = mandateOnly[0].content;
    for (const needle of [
        'MARKET DISCOVERY:',
        '`get_regime`',
        '`meta_label`',
        '`draw_tool_levels`',
        '`run_monte_carlo`',
        '`update_plan`',
    ]) {
        assert.ok(mandateText.includes(needle), `mandate with allToolNames missing ${needle}`);
    }

    // All 8 deferred chart actions must appear in loadable AND TOOL CATALOGUE, not in turnOne.
    const deferredCharts = [
        'mark_trade_levels', 'draw_tool_levels', 'draw_detected', 'clear_chart_drawings',
        'wake_me', 'cancel_watch', 'set_chart_timeframe', 'toggle_chart_study',
    ];
    const turnOneNames = new Set(exported.turnOne.map(t => t.function.name));
    const loadableNames = new Set(exported.loadable.map(t => t.function.name));
    assert.equal(loadableChartNames.length, 8);
    for (const name of deferredCharts) {
        assert.equal(turnOneNames.has(name), false, `${name} should be deferred, not Turn 1`);
        assert.equal(loadableNames.has(name), true, `${name} should be in exported.loadable`);
        assert.ok(exported.systemPrompt.includes(`- ${name}:`), `${name} should be in TOOL CATALOGUE`);
    }
});
