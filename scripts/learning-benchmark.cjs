#!/usr/bin/env node
/**
 * learning-benchmark — does the learning loop make the desk's calls better?
 * (`npm run bench:learning`)
 *
 * Replays two parts of the shipped loop on past data, paired and seeded, with
 * the scoring, as-of tape and bootstrap of `scripts/ablation.cjs` (shared
 * code, not a copy). Built to be RUN by the owner: a real run needs a provider
 * key the repo deliberately does not ship.
 *
 *   the RECALL HOLD    (DeskToolsService › recallHoldFor): a commit is held
 *                      when the graded record holds similar cases; the seat
 *                      reads the record and answers again.
 *   the REVIEW LESSONS (learning/deskReview): the desk reviews its own graded
 *                      record; the lessons it writes ride every later turn.
 *
 * DESIGN
 *   HISTORY (older window): the model decides on a seeded grid of (symbol,
 *     time) samples; the REAL resolver grades each bracket; every graded call
 *     becomes a TradeCase with its resolution time — the model's own record.
 *   REVIEW (at the end of history): ONE weekly review with the shipped packet,
 *     system prompt, parser and validator (buildReviewPacket, REVIEW_SYSTEM,
 *     parseReviewReply, applyReview) over that record. Its lessons — and the
 *     count of rules it staged for a shadow test — form the knowledge block
 *     (deskKnowledgeBlock), exactly what a desk turn's context carries.
 *   EVAL (recent window), four arms over the same samples:
 *     base     the first call, as is.
 *     recall   base, held when the record AS OF the decision has
 *              RECALL_HOLD_MIN_CASES+ similar cases, then answered again.
 *     lessons  a first call whose prompt also carries the knowledge block.
 *     full     lessons, then the same hold.
 *   base/recall share one first call; lessons/full share another.
 *
 * PRE-DECLARED COMPARISONS (no sweep; verdict lines in
 * docs/engineering/benchmarks.md):
 *   R1 PRIMARY (recall)   recall − base, all samples, non-decision = 0.
 *   R2 SECONDARY (recall) recall − base, held samples only.
 *   L1 PRIMARY (lessons)  lessons − base, all samples, non-decision = 0.
 *   F1 (whole loop)       full − base, all samples, non-decision = 0.
 *   A CI straddling zero reads "cannot tell yet — larger N", never "no effect".
 *
 * WHAT THIS DOES NOT MEASURE: rules going live (a shadow test needs 8+ forward
 * cases per situation — `npm run bench:harness` measures the shadow test), the
 * trader's own skips, daily reviews, or a record on another timeframe than 1h.
 *
 * USAGE
 *   Dry run (no provider — stand-in decisions and a stand-in review; real
 *   data, real resolver, real case book, real stores):
 *     node scripts/learning-benchmark.cjs --dry-run --samples 8 --history 24
 *   Real run (~history + 1 review + 2×eval + held calls):
 *     AUGUST_EVAL_BASE_URL=... AUGUST_EVAL_API_KEY=... AUGUST_EVAL_MODEL=... \
 *     node scripts/learning-benchmark.cjs --samples 40 --history 80
 *   Reproduce: --seed <n> --anchor <iso> (both are in the artifact).
 *   --no-cache bypasses the local as-of tape cache
 *   (`.probe-artifacts/bench-tape-cache/`); the as-of filter runs on cached
 *   candles exactly as on fresh ones.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const ab = require('./ablation.cjs');

const ROOT = path.resolve(__dirname, '..');
const TAPE_CACHE_HINT = path.join(ROOT, '.probe-artifacts', 'bench-tape-cache');
const LOOKBACK_EVAL_DAYS = 30;
const GAP_DAYS = 2; // history calls resolve (48h horizon) before eval starts
const HISTORY_DAYS = 30;
const BENCH_USER = 'bench';
const { HOUR, HORIZON_HOURS, DECISION_GRID_HOURS, SYMBOLS } = ab;
const DAY = 24 * HOUR;
const ARMS = ['base', 'recall', 'lessons', 'full'];
const COMPARISONS = [
    { id: 'R1', label: 'R1 PRIMARY (recall): recall − base, all samples', a: 'recall', b: 'base', onlyHeld: null },
    { id: 'R2', label: 'R2 SECONDARY (recall): recall − base, held samples only', a: 'recall', b: 'base', onlyHeld: 'recall' },
    { id: 'L1', label: 'L1 PRIMARY (lessons): lessons − base, all samples', a: 'lessons', b: 'base', onlyHeld: null },
    { id: 'F1', label: 'F1 (whole loop): full − base, all samples', a: 'full', b: 'base', onlyHeld: null },
];

const grid = (fromMs, toMs) => {
    const pairs = [];
    for (const symbol of SYMBOLS) {
        for (let t = fromMs; t <= toMs; t += DECISION_GRID_HOURS * HOUR) pairs.push({ symbol, decisionTime: t });
    }
    return pairs;
};

/** The provider-free stand-in for a first call (same rule as ablation's). */
const dryFirst = (tape, atr) => {
    const closes = tape.map(c => c.close);
    const last = closes[closes.length - 1];
    const up = last > closes[closes.length - 13];
    return { direction: up ? 'long' : 'short', entry: last, stop: up ? last - atr : last + atr, target: up ? last + 2 * atr : last - 2 * atr, confidence: 3 };
};

/** As-of tape, ATR, regime tag, pack and post tape for one sample — or the
 *  reason it was skipped. */
const prepare = async (m, s) => {
    let asOf;
    try { asOf = await ab.asOfTape(m.md, s.symbol, s.decisionTime); } catch (e) { return { skip: `tape fetch failed: ${e.message}` }; }
    const tape = asOf.tape;
    if (tape.length < 30) return { skip: `thin tape (${tape.length})` };
    if (tape.some(c => c.time + HOUR > s.decisionTime)) return { skip: 'look-ahead in as-of tape', integrity: true };
    const atrSeries = m.regime.atrSeries(tape, 14);
    const atr = atrSeries.length ? atrSeries[atrSeries.length - 1] : 0;
    if (!(atr > 0)) return { skip: 'ATR not measurable' };
    let post;
    try { post = await ab.postTape(m.md, s.symbol, s.decisionTime, HORIZON_HOURS); } catch (e) { return { skip: `post tape failed: ${e.message}` }; }
    const reg = m.regime.regimeRead(tape);
    return {
        tape, atr, post, dropped: asOf.dropped,
        regimeId: reg ? `${reg.direction}:${reg.volatility}` : 'unknown',
        pack: ab.buildRegimePack(m, tape, atr, s.symbol),
        situation: m.rb.benchSituation(tape.map(c => c.close), s.decisionTime),
    };
};

/** One first call. `knowledge` is the review's block, appended to the prompt
 *  the way a desk turn's context carries it; '' for the base arms. */
const firstCall = async (cfg, dryRun, s, prep, knowledge, m) => {
    if (dryRun) {
        const d = dryFirst(prep.tape, prep.atr);
        return { decision: knowledge ? m.rb.dryRunWithLessons(d, prep.situation, m.dr.readDeskReview(BENCH_USER).lessons) : d, text: '', tokens: 0 };
    }
    const prompt = ab.userPrompt(s.symbol, new Date(s.decisionTime).toISOString(), prep.tape, prep.pack.lines);
    const messages = [
        { role: 'system', content: ab.SYSTEM_PROMPT },
        { role: 'user', content: knowledge ? `${prompt}\n\n${knowledge}` : prompt },
    ];
    const r = await ab.callModel(cfg, messages);
    return { decision: ab.parseDecision(r.text), text: r.text, tokens: r.tokens, messages };
};

/** The recall hold on a first call: held → second call; otherwise unchanged. */
const applyHold = async (cfg, dryRun, m, first, s, prep, record, i) => {
    const plan = m.rb.planHold(first.decision, s.symbol, prep.situation, record);
    if (!plan.held) return { held: false, revision: 'not_held', decision: first.decision, extraTokens: 0 };
    let second = null;
    let extraTokens = 0;
    if (dryRun) {
        second = m.rb.dryRunSecond(first.decision, plan.summary);
    } else {
        try {
            const r = await ab.callModel(cfg, [
                ...first.messages,
                { role: 'assistant', content: first.text },
                { role: 'user', content: m.rb.holdMessage(plan.query, plan.summary) },
            ]);
            extraTokens = r.tokens;
            second = ab.parseDecision(r.text);
        } catch (e) { console.log(`  ⚠ eval ${i}: hold call failed (${e.message})`); }
    }
    return { held: true, revision: m.rb.classifyRevision(first.decision, second, true), decision: second, extraTokens, recallN: plan.summary.n, recallWorked: plan.summary.worked };
};

const runPool = async (items, concurrency, fn) => {
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (cursor < items.length) {
            const i = cursor;
            cursor += 1;
            await fn(items[i], i);
        }
    }));
};

const main = async () => {
    const args = ab.parseArgs(process.argv.slice(2));
    const dryRun = args['dry-run'] === true;
    const perArm = Math.max(2, Number(args.samples) || 40);
    const historyN = Math.max(2, Number(args.history) || 80);
    const seed = Number(args.seed) || 20261203;
    const concurrency = Math.max(1, Math.min(12, Number(args.concurrency) || 6));
    const noCache = args['no-cache'] === true;
    ab.setTapeCache(!noCache);
    // Reasoning-only gateways fix the temperature (SubQ rejects anything but
    // 1.0); allow an explicit override, default 0.2 so existing runs do not move.
    const temperatureRaw = args.temperature ?? process.env.AUGUST_EVAL_TEMPERATURE;
    let temperature = 0.2;
    if (temperatureRaw !== undefined) {
        if (String(temperatureRaw).toLowerCase() === 'omit' || String(temperatureRaw).toLowerCase() === 'none') {
            temperature = null;
        } else {
            const parsed = Number(temperatureRaw);
            if (!Number.isFinite(parsed)) { console.error(`learning-benchmark: --temperature needs a number, "omit" or "none", got "${temperatureRaw}"`); process.exit(1); }
            temperature = parsed;
        }
    }
    const cfg = {
        baseUrl: process.env.AUGUST_EVAL_BASE_URL,
        apiKey: process.env.AUGUST_EVAL_API_KEY,
        model: process.env.AUGUST_EVAL_MODEL,
        temperature,
    };
    if (!dryRun && (!cfg.baseUrl || !cfg.apiKey || !cfg.model)) {
        console.error('learning-benchmark: a real run needs AUGUST_EVAL_BASE_URL, AUGUST_EVAL_API_KEY and AUGUST_EVAL_MODEL (or use --dry-run).');
        process.exit(1);
    }
    let anchorMs = Date.now();
    if (args.anchor !== undefined) {
        const parsed = /^\d+$/.test(String(args.anchor)) ? Number(args.anchor) : Date.parse(args.anchor);
        if (!Number.isFinite(parsed)) { console.error(`learning-benchmark: --anchor needs an ISO date or epoch ms, got "${args.anchor}"`); process.exit(1); }
        anchorMs = parsed;
    }

    const m = ab.loadModules([
        `export * as rb from './src/services/learning/recallBenchmarkCore';`,
        `export * as cb from './src/services/learning/caseBook';`,
        `export * as dr from './src/services/learning/deskReview';`,
    ]);
    ab.installStorage();
    const rng = ab.mulberry32(seed);
    const evalEnd = anchorMs - HORIZON_HOURS * HOUR;
    const evalStart = anchorMs - LOOKBACK_EVAL_DAYS * DAY;
    const histEnd = evalStart - GAP_DAYS * DAY;
    const histStart = histEnd - HISTORY_DAYS * DAY;
    const historySamples = ab.sampleSlots(grid(histStart, histEnd), historyN, rng);
    const evalSamples = ab.sampleSlots(grid(evalStart, evalEnd), perArm, rng);
    console.log(`learning-benchmark: ${historySamples.length} history + ${evalSamples.length} eval samples, seed ${seed}, anchor ${new Date(anchorMs).toISOString()}, horizon ${HORIZON_HOURS}h, hold at ≥${m.cb.RECALL_HOLD_MIN_CASES} similar cases`);
    console.log(`  history window ${new Date(histStart).toISOString().slice(0, 10)} → ${new Date(histEnd).toISOString().slice(0, 10)}; eval window ${new Date(evalStart).toISOString().slice(0, 10)} → ${new Date(evalEnd).toISOString().slice(0, 10)}`);
    console.log(`  comparisons (PRE-DECLARED): ${COMPARISONS.map(c => c.label).join('; ')}`);
    console.log(`  tape cache: ${noCache ? 'DISABLED (--no-cache)' : `on (${path.relative(ROOT, TAPE_CACHE_HINT)})`}`);
    console.log(`  temperature: ${temperature === null ? 'omitted' : temperature}`);

    const skipLog = [];
    let integrityFailures = 0;
    let droppedPostDecision = 0;

    // ── HISTORY: the model's own graded record ──────────────────────────
    const history = [];
    let histAbstain = 0;
    let histFail = 0;
    await runPool(historySamples, concurrency, async (s, i) => {
        const prep = await prepare(m, s);
        if (prep.skip) { skipLog.push({ phase: 'history', sample: i, symbol: s.symbol, reason: prep.skip }); if (prep.integrity) integrityFailures += 1; return; }
        droppedPostDecision += prep.dropped;
        let first;
        try { first = await firstCall(cfg, dryRun, s, prep, '', m); } catch (e) { histFail += 1; console.log(`  ⚠ history ${i}: model call failed (${e.message})`); return; }
        const d = first.decision;
        if (!d) { histFail += 1; return; }
        if (d.direction === 'abstain') { histAbstain += 1; return; }
        const scored = ab.scoreDecision(m, d, { tape: prep.tape, post: prep.post, atr: prep.atr, decisionTime: s.decisionTime, packPrices: prep.pack.prices });
        if (typeof scored.netR !== 'number' || scored.resolvedAt === null) return;
        history.push(m.rb.historyCaseFrom({
            id: `h${i}`, symbol: s.symbol, decisionTime: s.decisionTime, direction: d.direction,
            netR: scored.netR, resolvedAt: scored.resolvedAt, situation: prep.situation, outcome: scored.outcome,
        }));
    });
    const histWorked = history.filter(h => h.case.worked).length;
    console.log(`\nhistory: ${history.length} graded call(s) (${histWorked} worked), ${histAbstain} abstain, ${histFail} unparseable/failed`);

    // ── REVIEW: the shipped weekly review over that record ──────────────
    const reviewAt = histEnd;
    const reviewCases = m.rb.recordAsOf(history, reviewAt);
    const env = m.dr.readDeskReview(BENCH_USER);
    const { packet, table } = m.dr.buildReviewPacket('weekly', reviewCases, env, BENCH_USER, reviewAt);
    let review = null;
    let reviewTokens = 0;
    try {
        let parsed;
        if (dryRun) {
            parsed = m.rb.dryRunReview(table);
        } else {
            const r = await ab.callModel(cfg, [{ role: 'system', content: m.dr.REVIEW_SYSTEM }, { role: 'user', content: packet }]);
            reviewTokens = r.tokens;
            parsed = m.dr.parseReviewReply(r.text);
        }
        if (parsed) review = m.dr.applyReview('weekly', parsed, table, BENCH_USER, reviewAt);
    } catch (e) { console.log(`  ⚠ review call failed (${e.message})`); }
    const lessons = m.dr.readDeskReview(BENCH_USER).lessons;
    console.log(`review: ${table.length} table row(s); ${review ? `${review.lessons} lesson(s), ${review.rules.length} rule(s) staged for a shadow test${review.dropped.length ? `, ${review.dropped.length} dropped by the validator` : ''}` : 'NO REVIEW (unparseable or failed) — the lessons arms equal base'}`);
    for (const l of lessons) console.log(`  lesson "${l.situation}" (${l.worked}/${l.n}): ${l.lesson}`);

    // ── EVAL: two first calls, four arms ─────────────────────────────────
    const rows = Object.fromEntries(ARMS.map(a => [a, []]));
    const holds = { recall: [], full: [] };
    await runPool(evalSamples, concurrency, async (s, i) => {
        const prep = await prepare(m, s);
        if (prep.skip) { skipLog.push({ phase: 'eval', sample: i, symbol: s.symbol, reason: prep.skip }); if (prep.integrity) integrityFailures += 1; return; }
        droppedPostDecision += prep.dropped;
        const knowledge = m.dr.deskKnowledgeBlock(BENCH_USER, s.decisionTime);
        const call = async (k) => {
            try { return await firstCall(cfg, dryRun, s, prep, k, m); } catch (e) { console.log(`  ⚠ eval ${i}: model call failed (${e.message})`); return { decision: null, text: '', tokens: 0, messages: [] }; }
        };
        const baseFirst = await call('');
        const lessonsFirst = knowledge ? await call(knowledge) : baseFirst;
        const ctx = { tape: prep.tape, post: prep.post, atr: prep.atr, decisionTime: s.decisionTime, packPrices: prep.pack.prices };
        const meta = { sample: i, symbol: s.symbol, regimeId: prep.regimeId };
        const record = m.rb.recordAsOf(history, s.decisionTime);
        rows.base.push({ ...meta, tokens: baseFirst.tokens, ...ab.scoreDecision(m, baseFirst.decision, ctx) });
        rows.lessons.push({ ...meta, tokens: lessonsFirst.tokens, knowledge: knowledge.length > 0, ...ab.scoreDecision(m, lessonsFirst.decision, ctx) });
        for (const [arm, first] of [['recall', baseFirst], ['full', lessonsFirst]]) {
            const h = first.decision ? await applyHold(cfg, dryRun, m, first, s, prep, record, i) : { held: false, revision: 'not_held', decision: null, extraTokens: 0 };
            const scored = ab.scoreDecision(m, h.decision, ctx);
            rows[arm].push({ ...meta, tokens: first.tokens + h.extraTokens, held: h.held, revision: h.revision, recallN: h.recallN, ...scored });
            if (h.held) holds[arm].push({ sample: i, revision: h.revision, recallN: h.recallN, recallWorked: h.recallWorked, firstNetR: ab.scoreDecision(m, first.decision, ctx).netR, secondNetR: scored.netR });
        }
    });

    // ── report ──────────────────────────────────────────────────────────
    const fmt = (x, d = 3) => (x === null || x === undefined ? '—' : x.toFixed(d));
    const pct = (x) => (x === null ? '—' : `${(x * 100).toFixed(0)}%`);
    console.log('\n── per-arm results ──');
    const stats = {};
    for (const arm of ARMS) {
        const st = ab.armStats(rows[arm]);
        stats[arm] = st;
        console.log(`${arm}: n=${st.n} scored=${st.scored} abstain=${pct(st.abstainRate)} hitRate=${pct(st.hitRate)} (of ${st.resolved}) avgNetR=${fmt(st.avgNetR)} (scored) avgNetRAll=${fmt(st.avgNetRAll)} (non-decision=0) Brier=${fmt(st.brier)} halluc=${pct(st.hallucinationRate)}`);
    }
    for (const arm of ['recall', 'full']) {
        const heldRows = rows[arm].filter(r => r.held);
        const byRevision = heldRows.reduce((acc, r) => { acc[r.revision] = (acc[r.revision] || 0) + 1; return acc; }, {});
        console.log(`\nholds (${arm}): ${heldRows.length}/${rows[arm].length} held (${pct(rows[arm].length ? heldRows.length / rows[arm].length : null)}) — ${Object.entries(byRevision).map(([k, v]) => `${k} ×${v}`).join(', ') || 'none'}`);
        for (const kind of ['kept', 'revised', 'abstained', 'flipped', 'unparseable']) {
            const hs = holds[arm].filter(h => h.revision === kind);
            if (hs.length === 0) continue;
            const d = hs.map(h => (h.secondNetR ?? 0) - (h.firstNetR ?? 0));
            console.log(`  ${kind}: n=${hs.length}, mean Δ net R vs the first call ${fmt(d.reduce((s, x) => s + x, 0) / d.length)}`);
        }
    }

    const netBy = (arm, onlyHeld) => new Map(rows[arm]
        .filter(r => !onlyHeld || rows[onlyHeld].some(h => h.sample === r.sample && h.held))
        .map(r => [r.sample, typeof r.netR === 'number' ? r.netR : 0]));
    console.log(`\n── the pre-declared comparisons (paired bootstrap, 10k)${dryRun ? ' — DRY RUN: these score STAND-IN RULES, not a model; they are NOT evidence' : ''} ──`);
    const comparisons = [];
    for (const c of COMPARISONS) {
        const r = ab.pairedBootstrap(netBy(c.a, c.onlyHeld), netBy(c.b, c.onlyHeld), seed);
        let verdict;
        if (!r.ci) verdict = `only ${r.common} paired sample(s) — cannot tell yet, larger N`;
        else if (r.ci[0] > 0) verdict = `${c.a} HELPS`;
        else if (r.ci[1] < 0) verdict = `${c.a} HURTS`;
        else verdict = 'CANNOT TELL YET (CI straddles zero — larger N), not "no effect"';
        comparisons.push({ ...c, ...r, verdict });
        console.log(`${c.label}: ${r.ci ? `${fmt(r.mean)} R per decision, 95% CI [${fmt(r.ci[0])}, ${fmt(r.ci[1])}] over ${r.common} pairs → ` : ''}${verdict}`);
    }
    const tokenCost = (arm) => (stats[arm].avgTokens ?? null);
    if (!dryRun) console.log(`\ncost: base ${fmt(tokenCost('base'), 0)} tokens/decision; recall ${fmt(tokenCost('recall'), 0)}; lessons ${fmt(tokenCost('lessons'), 0)}; full ${fmt(tokenCost('full'), 0)}; review ${reviewTokens}`);

    console.log(`\nintegrity: ${integrityFailures} as-of invariant failure(s) (must be 0); ${droppedPostDecision} post-decision bar(s) removed by the as-of filter`);
    console.log(`leakage guard: every recall record and the review hold only history cases resolved before the decision (history ends ${GAP_DAYS}d before eval starts; horizon ${HORIZON_HOURS}h)`);
    console.log(`skipped: ${skipLog.length}${skipLog.length ? ` — ${[...new Set(skipLog.map(s => s.reason.split(':')[0]))].join(', ')}` : ''}`);

    const provider = ab.providerStatsSnapshot();
    const tape = ab.tapeCacheStatsSnapshot();
    const counters = {
        http429: provider.http429,
        networkRetries: provider.networkRetries,
        failedCalls: provider.failedCalls,
        tapeCacheHits: tape.hits,
        tapeCacheMisses: tape.misses,
    };
    console.log(`retries: http429=${counters.http429}, networkRetries=${counters.networkRetries}, failedCalls=${counters.failedCalls}; tape cache: hits=${counters.tapeCacheHits}, misses=${counters.tapeCacheMisses}`);

    const artifact = {
        kind: 'learning-benchmark', seed, anchor: new Date(anchorMs).toISOString(), anchorIsDefault: args.anchor === undefined, dryRun,
        model: dryRun ? null : cfg.model, perArm, historyN, holdMinCases: m.cb.RECALL_HOLD_MIN_CASES,
        temperature: temperature === null ? 'omitted' : temperature,
        windows: { histStart, histEnd, evalStart, evalEnd },
        historySamples, evalSamples, history, review, lessons, rows, holds, stats, comparisons, skipped: skipLog, integrityFailures,
        counters,
    };
    const dir = path.join(ROOT, '.probe-artifacts');
    const file = path.join(dir, `learning-bench-${Date.now()}.json`);
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(artifact, null, 1)); console.log(`artifact: ${path.relative(ROOT, file)}`); } catch { /* best effort */ }
    if (dryRun) console.log('\nDRY RUN COMPLETE — stand-in decisions (momentum first call; abstain when a lesson or the shown record says the situation mostly fails) and a stand-in review. The data, case book, review stores, hold and scoring paths ran; the numbers say nothing about a model. A real run needs the AUGUST_EVAL_* env.');
    if (integrityFailures > 0) process.exit(2);
};

if (require.main === module) {
    main().catch((e) => {
        console.error(`learning-benchmark failed: ${e instanceof Error ? e.stack : String(e)}`);
        process.exit(1);
    });
}
