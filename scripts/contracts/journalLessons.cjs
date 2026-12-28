'use strict';
/** Rules, lessons and results learned from the journal. */

const { installBrowser, ok, readSource, loadModule, NOTEBOOK, notebookOf } = require('./kit.cjs');

// The trader's rules: when, and what to do.
const checkJournalRules = () => {
    const lf = loadModule('src/utils/learningRuleFormat.ts');
    const idx = loadModule('src/utils/learningRulesIndex.ts');
    const read = readSource;

    const legacy = [{
        id: 'lr-1',
        ifCondition: 'funding positive for 8 sessions while the low was swept',
        thenAction: 'go long only after the reclaim close',
        sourceTradeId: 't1',
        outcome: 'LOSS',
        coin: 'BTC',
        createdAt: '2026-01-01T00:00:00.000Z',
        useCount: 2,
        status: 'candidate',
    }];
    const first = lf.normalizeLearningRules(legacy);
    ok('rules: a legacy row becomes when + action with its metadata intact',
        first.migrated === true && first.rules.length === 1
        && first.rules[0].when === legacy[0].ifCondition
        && first.rules[0].action === legacy[0].thenAction
        && first.rules[0].outcome === 'LOSS' && first.rules[0].useCount === 2
        && !('ifCondition' in first.rules[0]) && !('thenAction' in first.rules[0]),
        JSON.stringify(first.rules[0]));

    const again = lf.normalizeLearningRules(first.rules);
    ok('rules: normalization is idempotent — a converted row cannot churn the store',
        again.migrated === false && JSON.stringify(again.rules) === JSON.stringify(first.rules));

    const broken = lf.normalizeLearningRules([
        { ifCondition: 'a trigger with no action', thenAction: '' },
        { when: 'a trigger', action: 'an action' },
    ]);
    ok('rules: a row that cannot be printed is dropped, a complete row survives',
        broken.migrated === true && broken.rules.length === 1
        && broken.rules[0].when === 'a trigger');

    const line = idx.buildLearningRulesIndex(first.rules, 6);
    ok('rules: the prompt line prints When → do, never IF/THEN',
        /When funding positive for 8 sessions while the low was swept → go long only after the reclaim close/.test(line)
        && /learned from a loss/.test(line) && !/\bIF\b/.test(line),
        line);
    ok('rules: no rows → no prompt block', idx.buildLearningRulesIndex([], 6) === '');

    const storageSrc = read('src/services/infrastructure/StorageService.ts');
    ok('rules: the store normalizes on read AND write (restores heal too)',
        (storageSrc.match(/normalizeLearningRules\(/g) || []).length >= 2);
    ok('rules: the writer emits when + action and never the old pair',
        /\bwhen,\s*\n\s*action,/.test(read('src/services/learning/learningRules.ts'))
        && !/\bifCondition:\s/.test(read('src/services/learning/learningRules.ts'))
        && !/\bthenAction:\s/.test(read('src/services/learning/learningRules.ts')));
};

// The lesson in a trade review: "When …, do …". The older "IF … THEN …" can still be read.
const checkLessonClause = () => {
    const lc = loadModule('src/utils/lessonClause.ts');
    const schema = loadModule('src/schemas/learning.ts');
    const reflection = loadModule('src/services/learning/tradeReflection/reflectOnTrade.ts');
    const { SETTLEMENT_REFLECTION_FALLBACK } = loadModule('src/services/learning/tradeReflection/reflectionPrompt.ts');

    const current = lc.parseLessonClauses('When the daily low is swept, do wait for the 1h reclaim close.');
    ok('lesson clause: the current sentence parses into when + action',
        current.length === 1
        && current[0].when === 'the daily low is swept'
        && current[0].action === 'wait for the 1h reclaim close',
        JSON.stringify(current));
    const legacy = lc.parseLessonClauses('IF the daily low is swept THEN wait for the 1h reclaim close.');
    ok('lesson clause: a legacy IF/THEN note still yields the same shape',
        legacy.length === 1 && legacy[0].when === 'the daily low is swept'
        && legacy[0].action === 'wait for the 1h reclaim close',
        JSON.stringify(legacy));
    ok('lesson clause: a placeholder side is dropped',
        lc.parseLessonClauses('When not applicable, do be more careful.').length === 0);

    const body = lc.formatSkillProcedure({ when: 'the sweep holds', action: 'enter on the reclaim' });
    ok('lesson clause: the procedure body writes When / What I do, no IF/THEN',
        /\*\*When:\*\* the sweep holds/.test(body) && /\*\*What I do:\*\* enter on the reclaim/.test(body)
        && !/\bIF\b|\bTHEN\b/.test(body), body);

    const note = reflection.renderPostMortem({
        whatHappened: 'The plan met its stop after a sweep.',
        lesson: 'Size the stop to the sweep, not the entry.',
        when: 'the daily low is swept',
        action: 'wait for the 1h reclaim close',
    }, 'mock-model');
    ok('reflection: the written note is When …, do … and never IF/THEN',
        note.includes('When the daily low is swept, do wait for the 1h reclaim close.')
        && !/\bIF\b|\bTHEN\b/.test(note), note);

    const parsedNew = schema.parseSettlementReflection({
        whatHappened: 'The plan met its stop after a sweep.',
        lesson: 'Size the stop to the sweep, not the entry.',
        when: 'the daily low is swept',
        action: 'wait for the 1h reclaim close',
    });
    ok('reflection: the schema accepts when/action',
        !!parsedNew && parsedNew.when === 'the daily low is swept' && parsedNew.action === 'wait for the 1h reclaim close');
    ok('reflection: a legacy-shaped answer no longer parses',
        schema.parseSettlementReflection({
            whatHappened: 'The plan met its stop after a sweep.',
            lesson: 'Size the stop to the sweep, not the entry.',
            ifCondition: 'the daily low is swept',
            thenAction: 'wait for the 1h reclaim close',
        }) === null);

    const prompt = SETTLEMENT_REFLECTION_FALLBACK;
    ok('reflection prompt: asks for when/action and no old pair',
        /"when":/.test(prompt) && /"action":/.test(prompt)
        && !/ifCondition|thenAction/.test(prompt));
};

// Results by regime and by setup. A filter that leaves nothing must say how much it covered, and an unknown name is
// refused.
const checkSetupResults = () => {
    const scs = loadModule('src/services/learning/pastTrades/setupRecord');
    const jt = loadModule('src/services/analysis/journalTools');
    const ids = loadModule('src/types/playbook').PLAYBOOK_IDS;
    const jRow = (o = {}) => ({
        id: o.id || `t${Math.random()}`,
        outcome: o.outcome || 'WIN',
        timestamp: '2026-11-01T00:00:00.000Z',
        analysis: {
            coinName: o.coin || 'BTCUSDT',
            direction: o.direction || 'Long',
            entryPoints: [{ price: '100' }],
            stopLoss: '98',
            takeProfit: [{ price: '104' }],
            marketConditions: { timeframeAlignment: o.regime || '—' },
            ...(o.playbook ? { playbookId: o.playbook } : {}),
        },
    });
    const rows = [
        jRow({ id: 'w1', outcome: 'WIN', regime: 'range:compressed' }),
        jRow({ id: 'w2', outcome: 'WIN', regime: 'range:compressed' }),
        jRow({ id: 'w3', outcome: 'WIN', regime: 'range:compressed' }),
        jRow({ id: 'w4', outcome: 'WIN', regime: 'range:compressed' }),
        jRow({ id: 'l1', outcome: 'LOSS', regime: 'range:compressed' }),
        jRow({ id: 'l2', outcome: 'LOSS', regime: 'range:compressed' }),
        jRow({ id: 't1', outcome: 'WIN', regime: 'trend:normal' }),
        jRow({ id: 'x1', outcome: 'WIN', regime: '—' }),
    ];
    ok('regime: the recorded composite parses; a dash is NOT a regime',
        scs.regimeOf(jRow({ regime: 'Range:Compressed' })) === 'range:compressed'
        && scs.regimeOf(jRow({})) === null);
    ok('regime: one axis segment matches its composite; another axis does not',
        scs.regimeMatches('range:compressed', 'compressed')
        && scs.regimeMatches('range:compressed', 'range:compressed')
        && !scs.regimeMatches('trend:normal', 'compressed'));
    ok('regime: a copied live regime_id drops its bar-count segment and still matches the row',
        jt.normaliseRegimeQuery('Trend:Normal:100') === 'trend:normal'
        && jt.normaliseRegimeQuery('range:compressed') === 'range:compressed');
    const bucket = scs.setupRecord({ coin: 'BTC', direction: 'Long' }, rows, { regime: 'range:compressed' });
    ok('regime: only rows recorded in the bucket enter a conditioned rate',
        bucket.sample === 6 && bucket.wins === 4 && bucket.losses === 2);
    ok('regime: coverage counts the rows that carry no regime, with the same predicate',
        scs.tradesOnSetup(rows, { coin: 'BTC' }).length === 8
        && scs.tradesOnSetup(rows, { coin: 'BTC' }).filter(t => scs.regimeOf(t)).length === 7);
    const out = JSON.parse(jt.runSetupBaseRateTool(rows, { coin: 'BTC', regime: 'range:compressed' }, 1));
    ok('setup_base_rate: a conditioned read reports its scope and the coverage behind it',
        out.data_quality.available === true
        && out.values.regime_conditioned === true
        && out.values.coverage.considered === 8
        && out.values.coverage.with_regime === 7
        && out.one_line_summary.includes('in regime range:compressed'));
    const unknown = JSON.parse(jt.runSetupBaseRateTool(rows, { coin: 'BTC', playbook: 'turtle-soup' }, 1));
    ok('setup_base_rate: an unknown detector id refuses BY NAME, never as a thin bucket',
        unknown.data_quality.available === false
        && /not a scan_playbooks detector id/.test(unknown.data_quality.reason)
        && unknown.data_quality.reason.includes('turtle_soup'));

    const pRows = [
        jRow({ id: 'p1', outcome: 'WIN', playbook: 'turtle_soup' }),
        jRow({ id: 'p2', outcome: 'WIN', playbook: 'turtle_soup' }),
        jRow({ id: 'p3', outcome: 'WIN', playbook: 'turtle_soup' }),
        jRow({ id: 'p4', outcome: 'LOSS', playbook: 'turtle_soup' }),
        jRow({ id: 'p5', outcome: 'LOSS', playbook: 'turtle_soup' }),
        jRow({ id: 'p6', outcome: 'WIN', playbook: 'vwap_reclaim' }),
        jRow({ id: 'p7', outcome: 'WIN' }),
    ];
    const tagged = scs.setupRecord({ coin: 'BTC', direction: 'Long' }, pRows, { playbook: 'turtle_soup' });
    ok('playbook: only plans tagged with the detector enter its rate',
        tagged.sample === 5 && tagged.wins === 3 && tagged.losses === 2);
    const none = JSON.parse(jt.runPlaybookAttributionTool(rows, 1));
    ok('playbook attribution: zero tagged plans is a REFUSAL, not nine empty rows',
        none.data_quality.available === false
        && none.values.coverage.tagged === 0
        && /no logged plan carries a playbook tag/.test(none.data_quality.reason));
    const att = JSON.parse(jt.runPlaybookAttributionTool(pRows, 1));
    const soup = att.values.playbooks.find(p => p.playbook === 'turtle_soup');
    const reclaim = att.values.playbooks.find(p => p.playbook === 'vwap_reclaim');
    ok('playbook attribution: a detector at the floor is measured; a one-row detector stays visibly thin',
        soup.sample === 5 && soup.thin === false && soup.wilson_95 !== null
        && reclaim.sample === 1 && reclaim.thin === true && reclaim.wilson_95 === null);
    ok('playbook attribution: untagged closed rows are counted under coverage, never assigned',
        att.values.coverage.closed === 7 && att.values.coverage.tagged === 6 && att.values.coverage.untagged === 1);
    ok('playbook attribution: every detector id is listed, measured or not',
        att.values.playbooks.length === ids.length && att.values.playbooks.every(p => ids.includes(p.playbook)));

    const pt = loadModule('src/services/trade/proposedTrade');
    const argsOf = (playbook) => ({ direction: 'Long', entry: 100, stopLoss: 98, takeProfits: [104], playbook });
    const good = pt.parseTradeProposal(argsOf('Turtle_Soup')).proposal;
    const bad = pt.parseTradeProposal(argsOf('turtle-soup')).proposal;
    ok('present_trade: a known detector id is normalised and kept; an unknown one is dropped',
        good.playbookId === 'turtle_soup' && bad.playbookId === undefined);
    ok('present_trade: the tag reaches the journal analysis',
        pt.buildProposedTradeAnalysis(good).playbookId === 'turtle_soup');
    const ptt = loadModule('src/services/trade/presentTradeTool');
    ok('present_trade receipt: a kept tag is confirmed, a dropped one is NAMED, no tag says nothing',
        ptt.playbookAttributionLine('turtle_soup', 'turtle_soup').includes('tagged turtle_soup')
        && ptt.playbookAttributionLine('turtle-soup', undefined).includes('NO playbook tag was recorded')
        && ptt.playbookAttributionLine(undefined, undefined) === '');

    const thick = scs.setupRecord({ coin: 'BTC', direction: 'Long' }, pRows);
    const pickThick = jt.pickBaseRate(thick, tagged, 'range:compressed');
    const pickThin = jt.pickBaseRate(
        thick,
        scs.setupRecord({ coin: 'BTC', direction: 'Long' }, pRows, { regime: 'range:compressed' }),
        'range:compressed',
    );
    ok('meta-label: the live regime bucket is used when it has the floor, and the scope names it',
        pickThick.stats === tagged && pickThick.scope === 'regime range:compressed');
    ok('meta-label: a thin regime bucket falls back to BLENDED and says why in the scope',
        pickThin.stats === thick && /^blended — the range:compressed bucket holds 0 closed row/.test(pickThin.scope));

    const desk = loadModule('src/services/analysis/DeskToolsService.ts');
    const presentDef = desk.CHART_ACTION_TOOL_DEFS.find(d => d.function.name === 'present_trade');
    const baseDef = desk.DESK_TOOL_DEFINITIONS.find(d => d.function.name === 'setup_base_rate');
    const attrDef = desk.DESK_TOOL_DEFINITIONS.find(d => d.function.name === 'playbook_attribution');
    const wanted = JSON.stringify([...ids]);
    ok('tools: both wire schemas carry the detector enum from ONE list',
        JSON.stringify(presentDef.function.parameters.properties.playbook.enum) === wanted
        && JSON.stringify(baseDef.function.parameters.properties.playbook.enum) === wanted
        && !!attrDef);
    ok('tools: the trade seat can call the attribution tool',
        loadModule('src/utils/toolKinds').DESK_TOOL_NAMES.includes('playbook_attribution'));
    const ml2 = loadModule('src/services/market/metaLabelCore');
    ok('meta-label: the rate line names its scope, so a blended fallback cannot read as conditioned',
        (() => {
            const r = ml2.metaLabel({
                plannedRr: 2, breakEvenWinRatePct: 36.7,
                baseRate: { sample: 30, winRate: 0.5, ciLow: 0.3, ciHigh: 0.7 },
                baseRateScope: 'regime range:compressed', regimeApplies: true,
                kellyHalfPct: null, openPlans: 0, correlated: false, drawdownLight: 'green',
            });
            return r.verdict === 'take' && r.reasons.some(x => x.includes('base rate 50% over 30 (regime range:compressed)'));
        })());
};

// The trade diary can be found by a search, and the last entries of a coin are given to its next analysis. This writes
// a win with a lesson and reads it back.
const checkTradeDiary = async () => {
    installBrowser('diary-contract-user');
    // Without the desktop's bridge, so that the browser's storage is used.

    // In one bundle, so that both use the same notebook.
    const bundle = loadModule('src/services/learning/recall/promptMemory.ts', {
        ...NOTEBOOK,
    });
    const mf = notebookOf(bundle);
    const USER = 'diary-contract-user';
    await mf.initMemoryFiles(USER);

    const nowIso = new Date().toISOString();
    const trade = {
        id: 'diary-c1', outcome: 'WIN', timestamp: nowIso, pnlPercent: 2.4,
        // A plain sentence, because headings are skipped.
        postMortem: 'I entered before the shelf reclaim confirmed and got swept by the retest.\nWait for the reclaim close before entering a shelf break.',
        analysis: { coinName: 'BTCUSDT', direction: 'Long' },
    };
    await mf.appendDiaryEntry(trade, USER);

    const ctx = bundle.getMemoryFilesContext({ coin: 'BTC', direction: 'Long', family: undefined, pattern: undefined });
    ok('diary: the OFFLOAD write is retrievable by the next LOAD on the same symbol',
        ctx.includes('[trader-diary/BTC]') && ctx.includes('got swept by the retest'),
        ctx.slice(-400));

    const notes = mf.searchNotebookNotes('BTC reclaim');
    ok('diary: recall can search the folder again (one bounded excerpt per hit)',
        notes.some(n => n.path.startsWith('trader-diary/')) && notes.every(n => n.excerpt.length <= 240),
        JSON.stringify(notes));

    const other = bundle.getMemoryFilesContext({ coin: 'ETH', direction: 'Neutral', family: undefined, pattern: undefined });
    ok('diary: a coin with no diary injects no diary block',
        !other.includes('trader-diary/'), other.slice(-200));

    // Of six entries only the last four are used.
    for (let i = 2; i <= 6; i += 1) {
        await mf.appendDiaryEntry({ ...trade, id: `diary-c${i}`, timestamp: nowIso }, USER);
    }
    const windowed = bundle.getMemoryFilesContext({ coin: 'BTC', direction: 'Long', family: undefined, pattern: undefined });
    ok('diary: the per-coin window keeps the newest entries, not the whole file',
        windowed.includes('[trader-diary/BTC]')
        && windowed.includes('diary-c6')
        && !windowed.includes('diary-c1')
        && !windowed.includes('diary-c2'),
        windowed.slice(-600));
};

module.exports = [checkJournalRules, checkLessonClause, checkSetupResults, checkTradeDiary];
