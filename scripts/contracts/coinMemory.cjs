'use strict';
/** What August keeps about each coin. */

const fs = require('fs');
const path = require('path');
const { installBrowser, ok, ROOT, loadModule, NOTEBOOK, notebookOf } = require('./kit.cjs');

// What August keeps about each coin: a short index, what goes in the prompt, and what is saved when a trade or a
// session ends. Saving and reading it is in `checkCoinMemory`.
const checkCoinMemoryRules = () => {
    const ms = loadModule('src/services/learning/MarketSchemaService.ts');
    const off = loadModule('src/services/learning/memoryOffload.ts');
    const ho = {
        ...loadModule('src/services/selfMod/promptRevision/finishedTrades.ts'), ...loadModule('src/services/selfMod/promptRevision/repeatedMistakes.ts'), ...loadModule('src/services/selfMod/promptRevision/measure.ts'), ...loadModule('src/services/selfMod/promptRevision/types.ts'),
    };
    const now = Date.now();

    // The coin's index file.
    const bare = ms.buildMarketSchemaContent('BTCUSDT', {});
    ok('market-schema: an unmeasured schema says unverified/convention, never a made-up number',
        bare.includes('units: unverified') && bare.includes('8h (convention, unmeasured)')
        && bare.includes(ms.SESSION_OVERLAP_LINE) && bare.includes(ms.REGIME_CONVENTION_LINE));
    const measured = ms.buildMarketSchemaContent('BTCUSDT', {
        tickSize: 0.1, stepSize: 0.001, baseAsset: 'BTC', quoteAsset: 'USDT',
        fundingIntervalHours: 4, fundingMeasured: true, nextFundingUtc: '16:00 UTC',
    });
    ok('market-schema: measured units and a measured funding schedule print as facts',
        measured.includes('tick 0.1 USDT') && measured.includes('step 0.001 BTC')
        && measured.includes('every 4h (measured)') && measured.includes('next 16:00 UTC'));
    ok('market-schema: the index file stays under its ceiling even with long traps',
        ms.buildMarketSchemaContent('BTCUSDT', {
            traps: Array.from({ length: 5 }, (_, i) => ({ line: `trap number ${i} ${'x'.repeat(200)}`, count: 3 })),
        }).length <= ms.MARKET_SCHEMA_FILE_MAX_CHARS);
    ok('market-schema: at most two trap lines ride the index',
        (ms.buildMarketSchemaContent('BTCUSDT', {
            traps: Array.from({ length: 5 }, (_, i) => ({ line: `trap ${i}`, count: 3 })),
        }).match(/^- trap:/gm) || []).length <= ms.SCHEMA_TRAP_MAX_LINES);

    // Mistakes to avoid: only real trades, and only what happened twice.
    const swept = (id, simulated) => ({
        id, outcome: 'LOSS', timestamp: new Date(now).toISOString(), simulated,
        analysis: { coinName: 'BTCUSDT', direction: 'Long' },
        resolutionRecord: { slHitThenReversedToTp: true },
    });
    ok('market-schema: two real swept stops write a trap; one is an anecdote',
        ms.learnedSchemaTraps('BTC', [swept('r1'), swept('r2')]).length === 1
        && ms.learnedSchemaTraps('BTC', [swept('r1')]).length === 0);
    ok('market-schema: a simulated paper loss never writes a real-market trap',
        ms.learnedSchemaTraps('BTC', [swept('r1'), swept('s1', true), swept('s2', true)]).length === 0);
    const rangeLoss = (id) => ({
        id, outcome: 'LOSS', timestamp: new Date(now).toISOString(),
        analysis: { coinName: 'BTCUSDT', direction: 'Long' },
        resolutionRecord: { regimeAtEntry: 'ranging', maeR: -1.1 },
    });
    ok('market-schema: the regime trap is entry-knowable (regime + ≥0.9R excursion)',
        ms.learnedSchemaTraps('BTC', [rangeLoss('g1'), rangeLoss('g2')]).some(t => /range\/compression/.test(t.line))
        && ms.learnedSchemaTraps('BTC', [{ ...rangeLoss('g3'), resolutionRecord: { regimeAtEntry: 'trending', maeR: -1.1 } }, rangeLoss('g4')]).length === 0);

    // The summary of a session has only real trades and a limit.
    const sessionTrade = (id, outcome, simulated) => ({
        id, outcome, simulated, timestamp: new Date(now).toISOString(),
        analysis: { coinName: 'BTCUSDT', direction: 'Long' },
        postMortem: 'Lesson: wait for the reclaim close before entering.',
    });
    const digest = off.buildSessionDigestBody('BTCUSDT', '2026-11-18', [
        sessionTrade('a', 'WIN'), sessionTrade('b', 'LOSS'), sessionTrade('c', 'LOSS', true),
    ]);
    ok('offload: the session digest tallies REAL trades only and names the lesson',
        digest.includes('2 real trades (1W/1L)') && digest.includes('wait for the reclaim close'));
    ok('offload: a session with no lesson says so honestly',
        off.buildSessionDigestBody('BTCUSDT', '2026-11-18', [{ ...sessionTrade('d', 'WIN'), postMortem: '' }])
            .includes('no single lesson named'));

    // Step 1: the real, filled trades of the period.
    const sig = (id, at, status, outcomeR, extra = {}) => ({
        signal: { id, coin: 'BTC', direction: 'long', emittedAt: at },
        resolution: { status, outcomeR, at, ...extra },
    });
    const summaries = ho.listFinishedTrades(
        [swept('j1'), { ...swept('j2'), simulated: true }],
        [sig('s1', now - 1000, 'lost', -1, { entryOpenR: -0.4 }), sig('s2', now - 2000, 'never_triggered', 0), sig('s3', now - 40 * 24 * 3600_000, 'lost', -1)],
        now,
    );
    ok('map-reduce 1: simulated rows, never_triggered and stale fills are not evidence',
        summaries.length === 2 && summaries.every(s => s.id !== 'j2' && s.id !== 's2' && s.id !== 's3'));
    ok('map-reduce 1: every summary carries its UTC session key',
        summaries.every(s => /^\d{4}-\d{2}-\d{2}$/.test(s.sessionKey)));

    // Only losses have a kind of mistake.
    const lossSummary = { id: 'x', source: 'signal', coin: 'BTC', direction: 'long', sessionKey: '2026-11-18', at: now, outcomeR: -1, won: false };
    ok('map-reduce kinds: a win or a non-negative expired fill indicts nothing',
        ho.mistakesOf({ ...lossSummary, won: true }).length === 0
        && ho.mistakesOf({ ...lossSummary, outcomeR: 0.2 }).length === 0);
    ok('map-reduce kinds: the memory-policy kinds are entry-knowable facts',
        ho.mistakesOf({ ...lossSummary, entryOpenR: -0.4 }).includes('entry-slippage')
        && ho.mistakesOf({ ...lossSummary, regimeAtEntry: 'ranging', maeR: -1.2 }).includes('regime-trap')
        && ho.mistakesOf({ ...lossSummary, regimeAtEntry: 'ranging', maeR: 1.2 }).includes('regime-trap')
        && ho.mistakesOf({ ...lossSummary, schemaPresentAtDecision: false }).includes('schema-gap')
        && ho.mistakesOf({ ...lossSummary, schemaPresentAtDecision: true }).length === 0);

    // Steps 2 and 3: by session, at least two, with the trades it is based on.
    const twoSessions = ho.listFinishedTrades([], [
        sig('a1', now - 1000, 'lost', -1, { gapAdjusted: true }),
        sig('a2', now - 26 * 3600_000, 'lost', -1, { gapAdjusted: true }),
    ], now);
    const candidates = ho.findRepeatedMistakes(twoSessions);
    ok('map-reduce 2: every mistake is counted once',
        JSON.stringify(ho.countMistakes(twoSessions)) === '{"stop-gap":2}');
    ok('map-reduce 3: two gap losses across two sessions qualify, and the spread is cited',
        candidates.length === 1 && candidates[0].kind === 'stop-gap' && candidates[0].sessionSpread.length === 2);
    ok('map-reduce 3: one failure of a kind is still an anecdote',
        ho.findRepeatedMistakes(twoSessions.slice(0, 1)).length === 0);

    // Compared with the average of the same period.
    const recipeRows = [];
    for (let i = 0; i < 4; i += 1) {
        recipeRows.push({ signal: { id: `scan-${i}`, coin: 'BTC', direction: 'long', emittedAt: now - i * 1000, memoryRecipe: { id: 'scan', chars: 100, blocks: [] } }, resolution: { status: 'lost', outcomeR: -1, at: now - i * 1000 } });
        recipeRows.push({ signal: { id: `plan-${i}`, coin: 'BTC', direction: 'long', emittedAt: now - i * 1000, memoryRecipe: { id: 'plan', chars: 100, blocks: [] } }, resolution: { status: 'won', outcomeR: 2, at: now - i * 1000 } });
    }
    const recipeSummaries = ho.listFinishedTrades([], recipeRows, now);
    const recipeCandidates = ho.findRepeatedMistakes(recipeSummaries);
    const blind = recipeCandidates.find(c => c.kind === 'recipe-blindspot');
    ok('map-reduce 3: a recipe hitting 0% vs a 50% base over 4 fills is a blind spot',
        Boolean(blind) && blind.recipeStats.recipeId === 'scan' && blind.recipeStats.fills === 4
        && blind.recipeStats.hitRate === 0 && blind.recipeStats.baseRate === 0.5);
    ok('map-reduce 3: a recipe under its fill floor is never indicted',
        ho.findRepeatedMistakes(ho.listFinishedTrades([], recipeRows.slice(0, 4), now))
            .every(c => c.kind !== 'recipe-blindspot'));

    // Earlier prompts, best first.
    const parent = (id, deltaPp, approvedAt) => ({
        id, promptId: 'analysis.risk_rules', text: `text-${id}`, kind: 'stop-gap',
        approvedAt, ledgerId: `ledger-${id}`, baseline: { hitRate: 0.5, samples: 10 },
        holdout: { fills: 6, won: 3, lost: 3, expired: 0, hitRate: 0.5 }, deltaPp, status: 'graded',
    });
    const ranked = ho.rankVersions([parent('low', -12, '2026-11-01T00:00:00Z'), parent('high', 5, '2026-11-02T00:00:00Z'), parent('measuring', null, '2026-11-03T00:00:00Z')]);
    ok('parent pool: rank is measured delta desc, ungraded parents do not rank',
        ranked.length === 2 && ranked[0].id === 'high' && ranked[1].id === 'low');

    // The changed prompt must reach the live chat.
    const turnSrc = fs.readFileSync(path.join(ROOT, 'src/services/trade/chatSurface/surfacePrompt.ts'), 'utf8');
    ok('o-150 reach: the desk seat resolves analysis.risk_rules through the override store',
        /getPrompt\('analysis\.risk_rules', RISK_MANAGEMENT_RULES\)/.test(turnSrc)
        && /\[mandate, riskMathBlock, goalsBlock/.test(turnSrc));
    // It runs when a trade ends and once in a while.
    const loggingSrc = fs.readFileSync(path.join(ROOT, 'src/services/tracking/settlementLearning.ts'), 'utf8');
    const heartbeatSrc = fs.readFileSync(path.join(ROOT, 'src/hooks/useLearningHeartbeat.ts'), 'utf8');
    ok('offload wiring: settlement syncs the schema, the heartbeat owns the session-close clock',
        /offloadOnTradeResolution\(trade, allTrades, username\)/.test(loggingSrc)
        && heartbeatSrc.split('runMemoryOffloadIfDue(').length - 1 === 2);
};

// The same with the real notebook, and without a network.
const checkCoinMemory = async () => {
    installBrowser('metaram-contract-user');
    // Without a network the measured half is missing, and the file still has its fixed notes.
    globalThis.fetch = async () => { throw new Error('contract: offline'); };

    const bundle = loadModule('src/services/learning/recall/promptMemory.ts', {
        ...NOTEBOOK,
        recall: 'src/services/learning/recall/recallTool.ts',
        ms: 'src/services/learning/MarketSchemaService.ts',
        off: 'src/services/learning/memoryOffload.ts',
        pref: 'src/services/infrastructure/PreferencesService.ts',
    });
    const { ms, off, pref } = bundle;
    const mf = notebookOf(bundle);
    const USER = 'metaram-contract-user';
    const now = Date.now();
    await mf.initMemoryFiles(USER);

    ok('metaram: the notebook seeds the market-schema folder',
        mf.getMemoryFiles().folders.some(f => f.name === 'market-schema'));

    await ms.syncMarketSchema('BTCUSDT', { tickSize: 0.1, stepSize: 0.001, baseAsset: 'BTC', quoteAsset: 'USDT' }, USER);
    ok('metaram: a bare-ticker LOAD query finds the pair-named schema file',
        ms.readMarketSchema('BTC').includes('tick 0.1 USDT'));

    const nowIso = new Date().toISOString();
    await mf.appendDiaryEntry({
        id: 'mr-diary-1', outcome: 'LOSS', timestamp: nowIso,
        analysis: { coinName: 'BTCUSDT', direction: 'Long' },
        postMortem: 'The stop sat inside the range noise.\nLesson: give the stop room beyond the swept edge.',
    }, USER);
    const ctx = bundle.getMemoryFilesContext({ coin: 'BTC', direction: 'Long', family: undefined, pattern: undefined });
    ok('metaram: LOAD injects the schema index, bounded, ahead of the diary',
        ctx.includes('[market-schema/BTC]') && ctx.includes('[trader-diary/BTC]')
        && ctx.indexOf('[market-schema/BTC]') < ctx.indexOf('[trader-diary/BTC]'));
    const schemaBlock = ctx.slice(ctx.indexOf('[market-schema/BTC]'), ctx.indexOf('[trader-diary/BTC]'));
    ok('metaram: the injected schema block respects its char ceiling',
        schemaBlock.length <= ms.MARKET_SCHEMA_MAX_CHARS + 40, `len=${schemaBlock.length}`);
    ok('metaram: the retrieval sources name the schema kind',
        bundle.listRetrievedMemorySources({ coin: 'BTC', direction: 'Long', family: undefined, pattern: undefined })
            .some(s => s.kind === 'schema' && s.path === 'market-schema/BTC'));
    const recall = JSON.parse(bundle.recall.handleRecallTool({ topic: 'BTC' }));
    ok('metaram: recall can pull the schema index too',
        typeof recall.result === 'string' && recall.result.includes('tick 0.1 USDT'));

    let refused = false;
    try {
        await mf.writeModelNote({ folder: 'market-schema', fileName: 'hack.md', content: 'not yours' }, USER);
    } catch { refused = true; }
    ok('metaram: the market-schema folder is harness-owned — model notes refuse', refused);

    // One entry for each coin and session.
    await mf.appendDiaryNote('BTCUSDT', 'session-2026-11-18-BTC', '2026-11-18 · session digest · BTCUSDT · 2 real trades (1W/1L)', USER);
    await mf.appendDiaryNote('BTCUSDT', 'session-2026-11-18-BTC', 'DUPLICATE', USER);
    const diary = ms.readMarketSchema('BTC'); // cache sanity
    void diary;
    const entries = mf.readDiaryEntries('BTC', 10);
    ok('metaram: the session digest lands once, deduped by its stable id',
        entries.filter(e => e.includes('session-2026-11-18-BTC')).length === 1
        && !entries.some(e => e.includes('DUPLICATE')));

    // A simulated trade is marked in the diary and never counts as a mistake.
    await mf.appendDiaryEntry({
        id: 'mr-sim-1', outcome: 'LOSS', timestamp: nowIso, simulated: true,
        analysis: { coinName: 'ETHUSDT', direction: 'Short' },
    }, USER);
    await mf.appendDiaryEntry({
        id: 'mr-sim-2', outcome: 'LOSS', timestamp: nowIso, simulated: true,
        analysis: { coinName: 'ETHUSDT', direction: 'Short' },
    }, USER);
    await mf.syncRecurringMistakes([
        { id: 'mr-sim-1', outcome: 'LOSS', timestamp: nowIso, simulated: true, analysis: { coinName: 'ETHUSDT', direction: 'Short' } },
        { id: 'mr-sim-2', outcome: 'LOSS', timestamp: nowIso, simulated: true, analysis: { coinName: 'ETHUSDT', direction: 'Short' } },
    ], USER);
    const ethDiary = mf.readDiaryEntries('ETH', 10).join('\n');
    const registry = mf.getMemoryFiles().files.find(f => f.name === 'recurring-mistakes.md');
    ok('metaram: paper diary entries are marked SIMULATED',
        ethDiary.includes('[SIMULATED]'));
    ok('metaram: paper losses never write the real registry',
        registry && !registry.content.includes('ETHUSDT Short ×2'));

    // A simulated trade does not change what August keeps about the coin.
    await off.offloadOnTradeResolution(
        { id: 'mr-sim-3', outcome: 'LOSS', timestamp: nowIso, simulated: true, analysis: { coinName: 'SOLUSDT', direction: 'Long' } },
        [], USER,
    );
    ok('offload: a simulated resolution writes no market schema',
        ms.readMarketSchema('SOL') === '');

    // The first run only notes the day. The next day it writes the summary.
    const first = await off.runMemoryOffloadIfDue(USER, [], now);
    ok('offload: the first pass adopts the open session without digesting it',
        first === null || first.sessionKey === null);
    const yesterday = new Date(now - 24 * 3600_000).toISOString().slice(0, 10);
    const resolvedYesterday = new Date(now - 24 * 3600_000).toISOString();
    await pref.setPreferenceObject(`memory_offload_v1_${USER}`, {
        lastPassAt: new Date(now - 2 * off.OFFLOAD_INTERVAL_MS).toISOString(),
        lastSignalResolutionAt: 0,
        lastSessionKey: yesterday,
    });
    const rollover = await off.runMemoryOffloadIfDue(USER, [
        { id: 'mr-y1', outcome: 'LOSS', timestamp: resolvedYesterday, outcomeResolvedAt: resolvedYesterday, analysis: { coinName: 'BTCUSDT', direction: 'Long' }, postMortem: 'Lesson: the funding clock squeezed the entry.' },
        { id: 'mr-y2', outcome: 'WIN', timestamp: resolvedYesterday, outcomeResolvedAt: resolvedYesterday, analysis: { coinName: 'BTCUSDT', direction: 'Long' } },
    ], now);
    ok('offload: a closed session digests its real coins and refreshes the schema',
        rollover && rollover.sessionKey === yesterday && rollover.digestCoins === 1
        && mf.readDiaryEntries('BTC', 10).some(e => e.includes(`session-${yesterday}-BTC`))
        && ms.readMarketSchema('BTC').length > 0);
    const again = await off.runMemoryOffloadIfDue(USER, [], now);
    ok('offload: the due-check makes a second tick free', again === null);
};

module.exports = [checkCoinMemoryRules, checkCoinMemory];
