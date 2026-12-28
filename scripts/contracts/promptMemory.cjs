'use strict';
/** Which memories go into a prompt, and what August learns from trades. */

const fs = require('fs');
const path = require('path');
const { installBrowser, ok, ROOT, readDeskSources, loadModule } = require('./kit.cjs');

// The recorder for "Improve future August models". Off means nothing is read or written. When full it refuses instead
// of deleting, and an export adds the result of each plan.
const checkTrainingRecorder = async () => {
    installBrowser();
    const tc = {
        ...loadModule('src/services/learning/trainingData/captureTurn'),
        ...loadModule('src/services/learning/trainingData/captureStore'),
        ...loadModule('src/services/learning/trainingData/exportCapturedTurns'),
    };
    const backing = new Map();
    let failReads = false;
    globalThis.electronAPI = {
        isElectron: true,
        store: {
            read: async (k) => {
                if (failReads) return { ok: false };
                return backing.has(k) ? { ok: true, value: backing.get(k) } : { ok: true, value: null };
            },
            write: async (k, v) => {
                // The real store takes text only.
                if (typeof v !== 'string') throw new TypeError('expected a string');
                backing.set(k, v);
                return { ok: true };
            },
        },
    };

    const stored = () => JSON.parse(backing.get(tc.TRAINING_CAPTURE_KEY) ?? 'null');
    const turn = (planId) => ({
        surface: 'chat', symbol: 'BTCUSDT',
        model: { provider: 'probe', model: 'probe-model' }, effort: 'medium',
        userText: 'what is the setup here?', finalText: 'Presented a long.',
        reasoning: 'thinking trace verbatim', toolEvents: ['receipt — plan ' + (planId ?? 'none')],
        actions: [], planId: planId ?? null, snapshot: null,
    });

    ok('capture: OFF (the default) stores NOTHING — no read, no write, no trace',
        (await tc.captureTurn(turn('p1'))).reason === 'disabled' && backing.size === 0);

    globalThis.localStorage.setItem(tc.TRAINING_CAPTURE_ENABLED_KEY, '1');
    const on1 = await tc.captureTurn(turn('plan-a'));
    const on2 = await tc.captureTurn({ ...turn('plan-b'), reasoning: 'second trace', playbookId: 'turtle_soup' });
    ok('capture: ON appends one record per settled turn, readable back whole',
        on1.ok && on2.ok && on2.recordCount === 2
        && stored().records[0].reasoning === 'thinking trace verbatim'
        && stored().records[1].planId === 'plan-b');

    const status = await tc.captureStatus();
    ok('capture: the status card reads the real count and the flag',
        status.enabled === true && status.desktop === true && status.recordCount === 2);

    // When it is full it refuses, and keeps what it has.
    for (let i = 0; i < tc.TRAINING_CAPTURE_MAX_RECORDS - 2; i++) await tc.captureTurn(turn('fill-' + i));
    const capped = await tc.captureTurn(turn('over-the-cap'));
    ok('capture: at the cap the append is REFUSED with the corpus intact — nothing evicted',
        capped.ok === false && capped.reason === 'cap'
        && stored().records.length === tc.TRAINING_CAPTURE_MAX_RECORDS
        && stored().refusedOnce === true);

    // The real export, from what was recorded above.
    const exported = await tc.exportCorpusJsonl([
        { planId: 'plan-a', json: { decision: { planId: 'plan-a' }, outcome: { outcome: 'WIN', realizedR: 1.4 } } },
    ]);
    const jsonl = exported.ok ? exported.jsonl : '';
    const rows = jsonl.split('\n').filter(Boolean).map(line => JSON.parse(line));
    const labeled = rows.find(r => r.output?.planId === 'plan-a');
    const withPlaybook = rows.find(r => r.output?.planId === 'plan-b');
    ok('capture: the export is JSONL, one line per turn, outcomes joined by planId',
        exported.ok
        && rows.length === tc.TRAINING_CAPTURE_MAX_RECORDS
        && labeled?.outcome?.outcome?.outcome === 'WIN'
        && labeled?.labeled === true
        && labeled?.output?.playbookId === null
        && withPlaybook?.output?.playbookId === 'turtle_soup');

    // Two records at the same time are both kept.
    backing.clear();
    const pair = await Promise.all([tc.captureTurn(turn('race-a')), tc.captureTurn(turn('race-b'))]);
    const raceRecords = stored()?.records ?? [];
    ok('capture: concurrent turns are serialized — both records land, neither is lost',
        pair.every(r => r.ok)
        && raceRecords.length === 2
        && raceRecords.map(r => r.planId).sort().join(',') === 'race-a,race-b',
        JSON.stringify(raceRecords.map(r => r.planId)));

    // When reading fails, nothing is written. Otherwise the one new record would replace all old ones.
    failReads = true;
    const beforeFail = backing.get(tc.TRAINING_CAPTURE_KEY);
    const failed = await tc.captureTurn(turn('after-failure'));
    const exportedFail = await tc.exportCorpusJsonl([]);
    ok('capture: a failed read refuses the write and the export, never overwrites the corpus',
        failed.ok === false && failed.reason === 'store-failed'
        && exportedFail.ok === false
        && backing.get(tc.TRAINING_CAPTURE_KEY) === beforeFail);
    failReads = false;
    ok('capture: the toggle flag does not ride in backups — it is a standalone key',
        tc.TRAINING_CAPTURE_ENABLED_KEY === 'training_capture_v1_enabled');
};

// The memories chosen for a question must reach the model, in the system text and within `EXTRA_CONTEXT_CHAR_CAP`.
const checkMemoryReachesModel = () => {
    const contextSrc = fs.readFileSync(path.join(ROOT, 'src/hooks/analysisPipeline/deskContext.ts'), 'utf8');
    const streamSrc = fs.readFileSync(path.join(ROOT, 'src/hooks/analysisPipeline/streamAnswer.ts'), 'utf8');
    const turnSrc = fs.readFileSync(path.join(ROOT, 'src/services/trade/chatSurfaceTurn.ts'), 'utf8');

    ok('O-145: the pipeline composes the slice and hands extraContext to the DESK turn',
        /const extraContext = blocks\.map\(block => block\.text\)\.filter\(Boolean\)\.join/.test(contextSrc)
        && streamSrc.indexOf('extraContext: request.context.extraContext,') > streamSrc.indexOf('runChatSurfaceTurn({'),
        'the bundle is composed but no arm receives it — O-145 again');

    ok('O-145: everything that is read becomes a block (no compose-and-drop)',
        ['recentLessons(', 'formatLossPrimingContext(', 'lastPostMortem(', 'memory.similarSetupsContext',
            'memory.regimeWeightingContext', 'memory.memoryFilesContext', "'provider-weighting', accuracy"]
            .every(part => contextSrc.slice(contextSrc.indexOf('const blocks')).includes(part)));

    ok('O-145: the desk turn puts extraContext into the SYSTEM text, capped',
        /const contextBlock = extraContext/.test(turnSrc)
        && /EXTRA_CONTEXT_CHAR_CAP/.test(turnSrc)
        && /\$\{prompt\.text\}\$\{contextBlock\}/.test(turnSrc),
        'guidance must ride the system role the seat reads, under the one cap');

    ok('O-145: the bot thread stays chat-only by ruling (no context argument to add)',
        ((m) => Boolean(m) && !/extraContext|request\.context/.test(m[1]))(
            /const streamBot = ([\s\S]*?streamChatAnswer\([\s\S]*?)const streamDesk/.exec(streamSrc)),
        'stage 20: bots answer their persona; the bundle is a desk-path carrier');
};

// Skills, rules and mistakes can say the same. Each sentence comes only once in the prompt, and a mistake is one line
// that points to its reviews.
const checkNoRepeatedSentences = () => {
    const d = loadModule('src/utils/memoryInjectionDedup.ts');

    ok('o-39 dedup: a reworded rule is dropped at sentence level',
        d.dedupeInjectionLines([
            '- Never risk more than 1% per trade.',
            '- Never risk more than 1% of the account on one trade.',
        ]).lines.length === 1,
        JSON.stringify(d.dedupeInjectionLines([
            '- Never risk more than 1% per trade.',
            '- Never risk more than 1% of the account on one trade.',
        ])));

    ok('o-39 dedup: a genuinely different rule survives the same seam',
        d.dedupeInjectionLines([
            '- Never risk more than 1% per trade.',
            '- Stop after two consecutive losses and review the day.',
        ]).lines.length === 2
        && d.dedupeInjectionLines([
            '- Never risk more than 1% per trade.',
            '- Risk 1% per trade and stop after two losses.',
        ]).lines.length === 2,
        'a compound rule is a different rule; so is a different rule entirely');

    ok('o-39 dedup: a repeated rule bullet loses to the line that carried it first',
        (() => {
            const r = d.dedupeInjectionLines([
                'funding-fade: Use when funding is stretched. Fade only at the upper band.',
                '- Use when funding is stretched beyond 2 standard deviations.',
            ]);
            return r.lines.length === 1 && r.droppedSentences === 1 && r.lines[0].includes('upper band');
        })());

    ok('o-39 dedup: headers and short structural lines are never eaten',
        d.dedupeInjectionBlocks(['[rules/risk-rules.md]', '[rules/risk-rules.md]']).blocks.length === 2);

    ok('o-39 dedup: cross-block — the second section loses the repeated rule, keeps its header',
        (() => {
            const r = d.dedupeInjectionBlocks([
                '[skills/breakout-retest]\nbreakout-retest: Never risk more than 1% per trade.',
                '[rules/risk-rules.md]\n- Never risk more than 1% of the account on one trade.',
            ]);
            return r.droppedSentences === 1 && r.blocks.length === 2
                && !r.blocks[1].includes('Never risk')
                && r.blocks[1].includes('[rules/risk-rules.md]');
        })());

    const mfReg = loadModule('src/services/learning/notebook/tradeLessons.ts');
    const mkLoss = (id, coin, dir, pct, ts) => ({
        id, outcome: 'LOSS', timestamp: ts, pnlPercent: pct,
        analysis: { coinName: coin, direction: dir },
    });
    const registry = mfReg.buildRecurringMistakesContent([
        mkLoss('a1', 'BTCUSDT', 'Short', -1.2, '2026-11-10T10:00:00.000Z'),
        mkLoss('a2', 'BTCUSDT', 'Short', -0.8, '2026-11-12T10:00:00.000Z'),
        mkLoss('a3', 'ETHUSDT', 'Long', -1.0, '2026-11-13T10:00:00.000Z'),
    ]);
    const row = registry.split('\n').find(l => l.includes('BTCUSDT Short'));
    ok('o-39 registry: the mistake row is symptom → pointer, one line, no prose',
        Boolean(row)
        && /×2/.test(row)
        && /get_trade_log BTCUSDT/.test(row)
        && !/I keep losing here/.test(row),
        row);
    ok('o-39 registry: the row still carries the coin where the retrieval matcher looks',
        Boolean(row) && row.includes('BTCUSDT '),
        'uncoveredMistakeLine matches ` ${COIN} ` — a registry row without it is unread');
};

// Which memories go with a question depends on the task: scan, plan or review. The choice is saved with the signal, so
// that its use can be measured.
const checkMemoryRecipes = () => {
    const mc = loadModule('src/hooks/analysisPipeline/memoryContext.ts');
    const { MEMORY_SLICE_RECIPES: recipes } = mc;

    ok('e5 recipes: exactly scan/plan/review, and plan is the FULL bundle',
        Object.keys(recipes).sort().join(',') === 'plan,review,scan'
        && recipes.plan.includeDiagnosisBrief && recipes.plan.includeSimilarSetups
        && recipes.plan.includeRegimeWeighting && recipes.plan.includeLearningInjection,
        JSON.stringify(Object.keys(recipes)));

    ok('e5 recipes: a scan and a review do NOT weigh provider votes',
        recipes.scan.includeLearningInjection === false && recipes.review.includeLearningInjection === false);

    ok('e5 recipes: an unknown task falls back to scan (never to plan)',
        mc.sliceRecipeFor(undefined).id === 'scan' && mc.sliceRecipeFor('nonsense').id === 'scan');

    ok('e5 recipes: a scan still reads the journal record (it is a leaner read, not a blinder)',
        recipes.scan.includeSimilarSetups === true && recipes.scan.includeRegimeWeighting === true);

    // From the question to the ledger. When one step drops it, nothing can be measured.
    const pipelineSrc = ['answerQuestion', 'streamAnswer', 'answerRow', 'deskContext']
        .map(name => fs.readFileSync(path.join(ROOT, `src/hooks/analysisPipeline/${name}.ts`), 'utf8')).join('\n');
    const turnSrc = fs.readFileSync(path.join(ROOT, 'src/services/trade/chatSurfaceTurn.ts'), 'utf8');
    const deskSrc = readDeskSources();
    const sigSrc = fs.readFileSync(path.join(ROOT, 'src/services/signals/emitSignal.ts'), 'utf8');
    ok('e5 threading: the pipeline derives the task, stamps runStats and the desk request',
        /isFullAnalysis\(input\) \? 'plan' : 'scan'/.test(pipelineSrc)
        && /memoryRecipe: request\.context\.memoryRecipe,/.test(pipelineSrc)
        && /memoryRecipe: context\.memoryRecipe,/.test(pipelineSrc));
    ok('e5 threading: the desk turn rides the stamp on its transport',
        /memoryRecipe: req\.memoryRecipe,/.test(turnSrc)
        && /memoryRecipe\?: import\('\.\.\/\.\.\/types\/signal'\)\.SignalMemoryRecipe;/.test(turnSrc));
    ok('e5 threading: the loop hands it to the executor, and emit_signal to the ledger',
        /memoryRecipe,/.test(deskSrc)
        && /context\.memoryRecipe \? \{ memoryRecipe: context\.memoryRecipe \} : \{\}/.test(deskSrc)
        && /memoryRecipe\?: SignalMemoryRecipe;/.test(deskSrc));
    ok('e5 threading: emitSignal writes the recipe onto the record',
        /\.\.\.\(context\.memoryRecipe \? \{ memoryRecipe: context\.memoryRecipe \} : \{\}\)/.test(sigSrc));
};

// August may propose one change to its prompt, from at least two trades with the same problem. Only the trader's tap
// applies it, and later signals show if it helped.
const checkPromptProposals = () => {
    const ho = {
        ...loadModule('src/services/selfMod/promptRevision/types.ts'), ...loadModule('src/services/selfMod/promptRevision/measure.ts'), ...loadModule('src/services/selfMod/promptRevision/finishedTrades.ts'), ...loadModule('src/services/selfMod/promptRevision/repeatedMistakes.ts'),
    };
    const repeated = (trades, signals) => ho.findRepeatedMistakes(ho.listFinishedTrades(trades, signals));
    const now = Date.now();
    const lossRow = (id, at, extra = {}) => ({
        signal: { id, coin: 'BTC', direction: 'long', emittedAt: at },
        resolution: { status: 'lost', outcomeR: -1, at, ...extra },
    });
    const mkTrade = (id, ts) => ({
        id, outcome: 'LOSS', timestamp: new Date(ts).toISOString(),
        analysis: { coinName: 'BTCUSDT', direction: 'Short' },
        resolutionRecord: { slHitThenReversedToTp: true },
    });

    ok('harness-opt: the N ≥ 2 floor — one failure of a kind proposes nothing',
        repeated([], [lossRow('s1', now - 1000, { entryOpenR: -0.4 })]).length === 0);

    ok('harness-opt: two entry-slippage losses meet the floor, with the measured facts cited',
        (() => {
            const kinds = repeated([], [
                lossRow('s1', now - 1000, { entryOpenR: -0.4 }),
                lossRow('s2', now - 2000, { entryOpenR: -0.3 }),
            ]);
            return kinds.length === 1 && kinds[0].kind === 'entry-slippage' && kinds[0].evidence.length === 2;
        })());

    ok('harness-opt: a WIN and a never_triggered row are not evidence',
        repeated([], [
            { signal: { id: 'w', coin: 'BTC', direction: 'long', emittedAt: now }, resolution: { status: 'won', outcomeR: 2, entryOpenR: -0.9, at: now } },
            lossRow('nt', now, { entryOpenR: -0.9 }),
        ].map(r => ({ ...r, resolution: r.resolution.status === 'never_triggered' ? { ...r.resolution, status: 'never_triggered' } : r.resolution }))).length === 0);

    ok('harness-opt: the journal\'s swept-stop outcome is a kind, and stale rows are out of the window',
        (() => {
            const fresh = repeated([mkTrade('t1', now - 1000), mkTrade('t2', now - 2000)], []);
            const stale = repeated([mkTrade('t1', now - 31 * 24 * 3600_000), mkTrade('t2', now - 32 * 24 * 3600_000)], []);
            return fresh.length === 1 && fresh[0].kind === 'stop-swept' && stale.length === 0;
        })());

    ok('harness-opt: the target is a NAMED registered prompt block, and the holdout bar is real',
        (() => {
            const reg = loadModule('src/constants/promptRegistry.ts');
            const entry = reg.PROMPT_REGISTRY.find(p => p.id === ho.TARGET_PROMPT_ID);
            return Boolean(entry) && typeof entry.fallback === 'string' && entry.fallback.length > 0;
        })() && typeof ho.HOLDOUT_MIN_FILLS === 'number' && ho.HOLDOUT_MIN_FILLS >= 4);

    ok('harness-opt: the holdout bar is a regression, not an absence of improvement',
        ho.HOLDOUT_REGRESSION_PP > 0 && ho.MIN_REPEATS === 2);

    // Approving is the only way to change a prompt, and the change is recorded.
    const svcSrc = fs.readFileSync(path.join(ROOT, 'src/services/selfMod/promptRevision/decisions.ts'), 'utf8');
    ok('harness-opt: only the APPROVE path writes a prompt, through the ledgered service',
        /proposePromptChange\(revision\.promptId, revision\.after, revision\.reason, \{ actor: 'agent' \}\)/.test(svcSrc)
        && svcSrc.split('proposePromptChange(').length - 1 === 1
        && /revertSelfChange\(revision\.ledgerId, 'owner'/.test(svcSrc));
    // Going back to an earlier prompt is the trader's tap too. The search for proposals itself writes nothing.
    const passBody = fs.readFileSync(path.join(ROOT, 'src/services/selfMod/promptRevision/pass.ts'), 'utf8');
    ok('harness-opt: the pass itself never writes — neither prompt writer in its body',
        passBody.length > 0 && !/savePromptOverride|proposePromptChange/.test(passBody));
    ok('harness-opt: rollback is the ONE override-store write, trader-gated and ledgered owner',
        svcSrc.split('savePromptOverride(').length - 1 === 1
        && /export const rollbackToVersion/.test(svcSrc)
        && /actor: 'owner'/.test(svcSrc)
        && /writeSelfChange\(row, username\)/.test(svcSrc));
    ok('harness-opt: the heartbeat owns the clock and the card owns the gate',
        /runPromptRevisionPass/.test(fs.readFileSync(path.join(ROOT, 'src/hooks/useLearningHeartbeat.ts'), 'utf8'))
        && /HarnessOptimizationCard/.test(fs.readFileSync(path.join(ROOT, 'src/components/journal/journalPage/AnalyticsPage.tsx'), 'utf8')));
};

module.exports = [
    checkTrainingRecorder,
    checkMemoryReachesModel,
    checkNoRepeatedSentences,
    checkMemoryRecipes,
    checkPromptProposals,
];
