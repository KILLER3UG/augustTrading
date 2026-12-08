#!/usr/bin/env node
/**
 * harness-benchmark — the parts of the learning loop and the harness that can
 * be measured WITHOUT a model or a key (`npm run bench:harness`).
 *
 * Four sections, each with its verdict line PRE-DECLARED in
 * docs/engineering/benchmarks.md (no threshold is chosen after a run):
 *
 *   recall    Does the record of similar graded cases predict the next case
 *             better than the plain base rate? (The recall hold shows that
 *             record; if it carries no information the hold costs a round for
 *             nothing.) Brier, paired bootstrap, at the shipped similarity
 *             floor and a stricter one (O-154).
 *   rules     The shadow test (deskRules › gradeDeskRule) replayed with
 *             stand-in weekly proposals: what it adopts, what it retires, and
 *             whether adopted skip rules would have removed losers.
 *   triggers  Standing triggers (triggerCore › stepTrigger) replayed on the
 *             real 5m tape: prior-day high/low crosses and session sweeps.
 *             Wakes per trigger-day, what the cooldown saves, whipsaws,
 *             follow-through.
 *   lanes     The retest and sweep findings as fixed long ENTRIES, graded by
 *             the signal resolver beside the ledger's SMA20 baseline lane
 *             (candidateLanes, O-163): fills, hit rate, net R per fill.
 *   digest    The dropped-turn digest (contextCompact) on vs off over
 *             synthetic long conversations: decisions that survive, and cost.
 *
 * TWO CASE STREAMS. The default stream is a STAND-IN: a momentum call every
 * 4h on each symbol, graded by the real resolver — it checks the MECHANISM
 * (does the situation taxonomy carry information at all?). `--backup <file>`
 * adds the owner's own case book (signals, graded skips, scanner picks) from
 * an exported backup — that stream is the EVIDENCE.
 *
 * USAGE
 *   node scripts/harness-benchmark.cjs                       # all sections, 45 days
 *   node scripts/harness-benchmark.cjs --only digest,rules   # a subset
 *   node scripts/harness-benchmark.cjs --backup august-backup.json
 *   --days <n> --anchor <iso> --seed <n>
 */
'use strict';

const fs = require('fs');
const path = require('path');
const ab = require('./ablation.cjs');

const ROOT = path.resolve(__dirname, '..');
const { HOUR, SYMBOLS, HORIZON_HOURS } = ab;
const DAY = 24 * HOUR;
const M5 = 5 * 60_000;
const SECTIONS = ['recall', 'rules', 'triggers', 'lanes', 'digest'];

const fmt = (x, d = 3) => (x === null || x === undefined || Number.isNaN(x) ? '—' : x.toFixed(d));
const pct = (x) => (x === null || x === undefined ? '—' : `${(x * 100).toFixed(0)}%`);
const meanOf = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

/** One-sample bootstrap CI of a mean, via the paired helper against zeros. */
const meanCi = (values, seed) => {
    const a = new Map(values.map((v, i) => [i, v]));
    const b = new Map(values.map((_, i) => [i, 0]));
    return ab.pairedBootstrap(a, b, seed);
};

const verdictOf = (r, better, worse) => {
    if (!r.ci) return `CANNOT TELL — only ${r.common} pair(s)`;
    if (r.ci[0] > 0) return better;
    if (r.ci[1] < 0) return worse;
    return 'CANNOT TELL YET (CI straddles zero — more data), not "no effect"';
};

/** The futures endpoint returns ≤1500 bars a call; page through the window. */
const pagedTape = async (m, symbol, tf, start, end) => {
    const step = (tf === '5m' ? M5 : HOUR) * 1400;
    const out = [];
    const log = console.log;
    console.log = () => {};
    try {
        for (let t = start; t < end; t += step) {
            const chunk = await m.md.fetchFuturesOHLCVFromTime(symbol, tf, t, Math.min(end, t + step - 1));
            for (const c of chunk) if (!out.length || c.time > out[out.length - 1].time) out.push(c);
        }
    } finally {
        console.log = log;
    }
    return out;
};

const { installStorage } = ab;

/** The owner's case book, read by the shipped readers from a backup file. */
const backupStream = async (m, file) => {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const data = raw && typeof raw === 'object' && raw.data && typeof raw.data === 'object' ? raw.data : raw;
    const entries = {};
    for (const [k, v] of Object.entries(data)) entries[k] = typeof v === 'string' ? v : JSON.stringify(v);
    installStorage(entries);
    const ledgerKey = Object.keys(data).find(k => k.startsWith('signal_ledger_v1:') || k.startsWith('candidate_log_v1:') || k.startsWith('case_book_archive_v1:'));
    const user = typeof data.last_active_user === 'string' && data.last_active_user
        ? data.last_active_user
        : ledgerKey ? ledgerKey.split(':').slice(1).join(':') : 'default';
    // The durable archive travels as a sidecar record in the profile backup
    // (ExportService). `readAllCases` reads the INSTALLED ledger through this
    // bench's storage shim, not the archive's IndexedDB store, so merge the
    // record explicitly: --backup must grade the unbroken history, not the
    // 150-row display slice the ledger keeps.
    const archived = m.ac.parseCaseArchive(data[`case_book_archive_v1:${user}`]).cases;
    const ledgerCases = await m.cb.readAllCases(user);
    const cases = m.ac.mergeCaseArchive(archived, ledgerCases).sort((a, b) => b.at - a.at);
    // A case's grade lands at its horizon; the record at a decision holds only
    // cases graded before it (48h for signals and skips, 24h for scanner picks).
    return { user, stream: cases.map(c => ({ case: c, resolvedAt: c.at + (c.kind === 'candidate' ? 24 : HORIZON_HOURS) * HOUR })) };
};

/** The stand-in stream: a momentum call every 4h per symbol, real resolver. */
const standInStream = (m, tapes, start, end) => {
    const stream = [];
    for (const [symbol, { h1, m5 }] of Object.entries(tapes)) {
        for (let t = start; t <= end - HORIZON_HOURS * HOUR; t += 4 * HOUR) {
            const tape = h1.filter(c => c.time + HOUR <= t).slice(-100);
            if (tape.length < 60) continue;
            const atrS = m.regime.atrSeries(tape, 14);
            const atr = atrS[atrS.length - 1];
            if (!(atr > 0)) continue;
            const closes = tape.map(c => c.close);
            const last = closes[closes.length - 1];
            const up = last > closes[closes.length - 13];
            const d = { direction: up ? 'long' : 'short', entry: last, stop: up ? last - atr : last + atr, target: up ? last + 2 * atr : last - 2 * atr, confidence: 3 };
            const post = m5.filter(c => c.time >= t && c.time + M5 <= t + HORIZON_HOURS * HOUR);
            const s = ab.scoreDecision(m, d, { tape, post, atr, decisionTime: t, packPrices: [] });
            if (typeof s.netR !== 'number' || s.resolvedAt === null) continue;
            stream.push(m.rb.historyCaseFrom({
                id: `${symbol}-${t}`, symbol, decisionTime: t, direction: d.direction, netR: s.netR,
                resolvedAt: s.resolvedAt, situation: m.rb.benchSituation(closes, t), outcome: s.outcome,
            }));
        }
    }
    return stream;
};

const runRecall = (m, label, stream, seed, report) => {
    console.log(`\n[recall · ${label}] ${stream.length} case(s)`);
    // The O-154 holdout candidates (docs/engineering/benchmarks.md): the floor,
    // and whether the hold needs the record to DIFFER from the base rate.
    const candidates = [
        { floor: 3, differs: false }, { floor: 5, differs: false },
        { floor: 3, differs: true }, { floor: 5, differs: true },
        { floor: 3, differs: false, shrink: m.cb.RECALL_SHRINK_PRIOR },
    ];
    for (const { floor, differs, shrink = 0 } of candidates) {
        const r = m.hb.recallSignal(stream, floor, undefined, differs, shrink);
        const pairs = ab.pairedBootstrap(
            new Map(r.rows.map(x => [x.index, (x.pBase - x.worked) ** 2])),
            new Map(r.rows.map(x => [x.index, (x.pRecord - x.worked) ** 2])),
            seed,
        );
        // The shipped rule after the 2026-12-07 live run: the similarity floor
        // AND the record separating from the base rate (caseBook › recallHoldPasses),
        // at RECALL_HOLD_MIN_CASES. The older floor-alone candidates stay in the
        // sweep as the comparison the change is judged against.
        const shipped = floor === m.cb.MIN_SIMILARITY && differs && shrink === 0;
        const verdict = verdictOf(pairs, 'the record PREDICTS (keep the hold)', 'the record MISLEADS (cut or re-key the hold)');
        const name = `floor${floor}${differs ? '+differs' : ''}${shrink ? '+shrunk' : ''}`;
        console.log(`  ${name}${shipped ? ' (shipped)' : ''}: hold fires on ${r.held}/${r.graded} (${pct(r.graded ? r.held / r.graded : null)}); Brier record ${fmt(r.brierRecord)} vs base ${fmt(r.brierBase)}; base − record = ${fmt(pairs.mean, 4)} CI [${fmt(pairs.ci?.[0], 4)}, ${fmt(pairs.ci?.[1], 4)}] → ${verdict}`);
        report.push({ section: 'recall', stream: label, candidate: name, floor, differs, shipped, held: r.held, graded: r.graded, brierRecord: r.brierRecord, brierBase: r.brierBase, diff: pairs, verdict });
    }
};

const runRules = (m, label, stream, seed, report) => {
    const r = m.hb.simulateRules(stream);
    console.log(`\n[rules · ${label}] stand-in proposals ${r.proposed}, adopted ${r.adopted}, retired ${Object.entries(r.retired).map(([k, v]) => `${k} ×${v}`).join(', ') || 'none'}`);
    const removed = r.affected.filter(a => a.skipped);
    const pairs = ab.pairedBootstrap(
        new Map(r.affected.map(a => [a.index, a.skipped ? 0 : a.r])),
        new Map(r.affected.map(a => [a.index, a.r])),
        seed,
    );
    let verdict;
    if (r.adopted < 3) verdict = `NOT ENOUGH ADOPTIONS (${r.adopted}) — the shadow test is not reaching a decision on this stream`;
    else verdict = verdictOf(pairs, 'adopted skips REMOVED LOSERS (keep)', 'adopted skips REMOVED WINNERS (cut or retune)');
    console.log(`  adopted skip rules covered ${removed.length}/${r.affected.length} later case(s): their mean R ${fmt(meanOf(removed.map(a => a.r)))}, hit ${pct(removed.length ? removed.filter(a => a.worked).length / removed.length : null)}`);
    console.log(`  with rules − without = ${fmt(pairs.mean, 4)} R per case CI [${fmt(pairs.ci?.[0], 4)}, ${fmt(pairs.ci?.[1], 4)}] → ${verdict}`);
    console.log(`  adopted take rules: ${r.take.worked}/${r.take.n} worked vs ${r.take.baseWorked}/${r.take.baseN} of all cases while one was in force (context only — a take rule never gates)`);
    report.push({ section: 'rules', stream: label, proposed: r.proposed, adopted: r.adopted, retired: r.retired, removed: removed.length, affected: r.affected.length, diff: pairs, take: r.take, verdict });
};

const atrAt = (m, h1, t) => {
    const tape = h1.filter(c => c.time + HOUR <= t).slice(-60);
    const s = tape.length >= 20 ? m.regime.atrSeries(tape, 14) : [];
    return s.length ? s[s.length - 1] : null;
};

const runTriggers = (m, tapes, start, end, seed, report) => {
    console.log('\n[triggers] prior-day high/low crosses (armed 24h each day) and standing session sweeps, 4 marks per 5m bar');
    // Both confirm rules, side by side; the verdict judges the shipped default (close).
    const blank = () => ({ triggerDays: 0, fires: 0, noCooldown: 0, whipsaw: 0, closeBack: 0, moves: [] });
    const CONFIRMS = ['close2', 'close', 'touch', 'retest'];
    const crossBy = Object.fromEntries(CONFIRMS.map(c => [c, blank()]));
    // The verdict judges the shipped default.
    const cross = crossBy[m.tc.DEFAULT_CROSS_CONFIRM];
    const sweep = { triggerDays: 0, fires: 0, noCooldown: 0, reclaimed: 0, moves: [] };
    for (const [symbol, { h1, m5 }] of Object.entries(tapes)) {
        for (let d0 = Math.ceil(start / DAY) * DAY + DAY; d0 + DAY <= end; d0 += DAY) {
            const prev = m5.filter(b => b.time >= d0 - DAY && b.time < d0);
            if (prev.length < 200) continue;
            const pdh = Math.max(...prev.map(b => b.high));
            const pdl = Math.min(...prev.map(b => b.low));
            const atr = atrAt(m, h1, d0);
            for (const [level, side] of [[pdh, 'above'], [pdl, 'below']]) {
                for (const confirm of CONFIRMS) {
                    const acc = crossBy[confirm];
                    const cond = { kind: 'price_cross', symbol, level, side, confirm };
                    const fires = m.hb.replayTrigger(cond, m5, d0, d0 + DAY);
                    acc.triggerDays += 1;
                    acc.fires += fires.length;
                    acc.noCooldown += m.hb.replayTrigger(cond, m5, d0, d0 + DAY, { cooldown: false }).length;
                    for (const f of fires) {
                        const ft = m.hb.crossFollowThrough(m5, f, level, side, atr ?? 0);
                        if (ft.whipsaw) acc.whipsaw += 1;
                        if (ft.closeBack) acc.closeBack += 1;
                        if (ft.moveAtr !== null) acc.moves.push(ft.moveAtr);
                    }
                }
            }
        }
        const rangeCache = new Map();
        for (const session of ['Asia', 'London', 'NewYork']) {
            for (const side of ['low', 'high']) {
                const cond = { kind: 'session_sweep', symbol, session, side };
                const range = (nowMs) => {
                    const win = m.tc.lastCompletedSession(session, nowMs);
                    const key = `${session}:${win.start}`;
                    if (!rangeCache.has(key)) rangeCache.set(key, m.tc.sessionRangeFrom(m5, win));
                    return rangeCache.get(key);
                };
                const armed = start + DAY;
                const fires = m.hb.replayTrigger(cond, m5, armed, end, { range });
                sweep.triggerDays += (end - armed) / DAY;
                sweep.fires += fires.length;
                sweep.noCooldown += m.hb.replayTrigger(cond, m5, armed, end, { range, cooldown: false }).length;
                for (const f of fires) {
                    const r = range(f.at);
                    if (!r) continue;
                    const lvl = side === 'low' ? r.low : r.high;
                    const after = m5.slice(f.barIndex + 1, f.barIndex + 13);
                    if (after.some(b => (side === 'low' ? b.close > lvl : b.close < lvl))) sweep.reclaimed += 1;
                    const at = m5[f.barIndex + 48];
                    const atr = atrAt(m, h1, f.at);
                    // Reversal direction: back up after a low sweep, back down after a high one.
                    if (at && atr) sweep.moves.push((side === 'low' ? at.close - lvl : lvl - at.close) / atr);
                }
            }
        }
    }
    const cm = meanCi(cross.moves, seed);
    const sm = meanCi(sweep.moves, seed + 7);
    const crossWakes = cross.triggerDays ? cross.fires / cross.triggerDays : null;
    const crossWhip = cross.fires ? cross.whipsaw / cross.fires : null;
    const saved = cross.noCooldown + sweep.noCooldown ? 1 - (cross.fires + sweep.fires) / (cross.noCooldown + sweep.noCooldown) : null;
    const tm = meanCi(crossBy.touch.moves, seed + 3);
    const tb = crossBy.touch;
    const line = (a, f) => `${a.fires} wake(s) over ${a.triggerDays} trigger-day(s) = ${fmt(a.triggerDays ? a.fires / a.triggerDays : null, 2)}/day; without the cooldown ${a.noCooldown}; whipsaw within 30m ${pct(a.fires ? a.whipsaw / a.fires : null)} (closed back through: ${pct(a.fires ? a.closeBack / a.fires : null)}, diagnostic); 1h follow-through ${fmt(f.mean)} ATR CI [${fmt(f.ci?.[0])}, ${fmt(f.ci?.[1])}]`;
    const LABEL = { touch: 'first touch (opt-in)', close: 'one 5m close (opt-in)', close2: 'two 5m closes in a row', retest: 'break, retest and hold (opt-in, O-156 trial)' };
    const candidates = [];
    for (const c of CONFIRMS) {
        const a = crossBy[c];
        const f = a === cross ? cm : c === 'touch' ? tm : meanCi(a.moves, seed + 11);
        console.log(`  price_cross, ${LABEL[c]}${a === cross ? ' (DEFAULT)' : ''}: ${line(a, f)}`);
        // `retest` is opt-in by declaration: never a default candidate.
        if (c !== 'touch' && c !== 'retest') candidates.push({ confirm: c, wakes: a.triggerDays ? a.fires / a.triggerDays : null, whipsaw: a.fires ? a.whipsaw / a.fires : null, closeBack: a.fires ? a.closeBack / a.fires : null, follow: f, fires: a.fires });
    }
    // The holdout trial's declared selection rule (benchmarks.md): among
    // candidates with ≤ 2 wakes/trigger-day and a follow-through CI lower bound
    // above 0, the lowest whipsaw; ties → fewer wakes.
    const eligible = candidates.filter(c => c.wakes !== null && c.wakes <= 2 && c.follow.ci && c.follow.ci[0] > 0 && c.whipsaw !== null);
    eligible.sort((a, b) => a.whipsaw - b.whipsaw || a.wakes - b.wakes);
    const pick = eligible[0]?.confirm ?? null;
    // The retest trial's declared ship rule (benchmarks.md): vs the default.
    {
        const r = crossBy.retest;
        const rf = meanCi(r.moves, seed + 13);
        const rWakes = r.triggerDays ? r.fires / r.triggerDays : null;
        const rWhip = r.fires ? r.whipsaw / r.fires : null;
        const pass = rWhip !== null && crossWhip !== null && rWhip < crossWhip
            && rf.ci && rf.ci[0] > 0 && rWakes !== null && rWakes >= 0.2;
        console.log(`  retest trial ship rule → ${pass ? 'PASSES (ships opt-in)' : 'FAILS (remove the mode)'}: whipsaw ${pct(rWhip)} vs default ${pct(crossWhip)}, follow-through CI low ${fmt(rf.ci?.[0])}, ${fmt(rWakes, 2)} wakes/trigger-day (needs ≥ 0.2)`);
        report.push({ section: 'triggers.retest', wakes: rWakes, whipsaw: rWhip, follow: rf, pass });
    }
    console.log(`  holdout selection rule (decides only on a trial's selection window) → ${pick ? `pick ${pick}` : 'no candidate is eligible'} (eligible: ${eligible.map(c => c.confirm).join(', ') || 'none'})`);
    console.log(`  session_sweep: ${sweep.fires} wake(s) over ${fmt(sweep.triggerDays, 0)} trigger-day(s) = ${fmt(sweep.triggerDays ? sweep.fires / sweep.triggerDays : null, 2)}/day; without the cooldown ${sweep.noCooldown}; reclaimed within 1h ${pct(sweep.fires ? sweep.reclaimed / sweep.fires : null)}; 4h move in the reversal direction ${fmt(sm.mean)} ATR CI [${fmt(sm.ci?.[0])}, ${fmt(sm.ci?.[1])}]`);
    const noisy = crossWakes !== null && crossWakes > 2;
    const whippy = crossWhip !== null && crossWhip > 0.5;
    const verdict = noisy || whippy
        ? `ENHANCE — ${noisy ? `${fmt(crossWakes, 2)} wakes/trigger-day is over 2` : ''}${noisy && whippy ? '; ' : ''}${whippy ? `${pct(crossWhip)} of crosses whipsaw (over 50%): the default rule still trades back through the level` : ''}`
        : 'KEEP the edge rule — wakes and whipsaws are under their lines';
    const cooldownVerdict = saved === null ? 'CANNOT TELL — no fires' : saved >= 0.1 ? `the cooldown EARNS ITS PLACE (removes ${pct(saved)} of wakes)` : `the cooldown is NEAR-INERT (removes ${pct(saved)} of wakes; under 10%)`;
    console.log(`  → ${verdict}; ${cooldownVerdict}`);
    report.push({ section: 'triggers', candidates, pick, cross: { ...cross, moves: undefined, follow: cm }, touch: { ...tb, moves: undefined, follow: tm }, sweep: { ...sweep, moves: undefined, follow: sm }, cooldownSaved: saved, verdict, cooldownVerdict });
};

const runLanes = (m, tapes, seed, report) => {
    console.log('\n[lanes] fixed long entries, baseline bracket (stop -1%, target +2%, 4h), the ledger resolver, costs included');
    const lanes = [
        { id: 'sma20 (baseline)', run: (m5) => m.bl.resolveLongLane(m.bl.BASELINE_RULE, m5, m.bl.momentumEntryIndices(m5)) },
        { id: 'retest', run: (m5) => m.cl.retestLaneFor(m5) },
        { id: 'sweep', run: (m5) => m.cl.sweepLaneFor(m5) },
    ];
    const rows = [];
    for (const lane of lanes) {
        let signals = 0;
        let fills = 0;
        let wins = 0;
        const rs = [];
        for (const { m5 } of Object.values(tapes)) {
            const r = lane.run(m5);
            signals += r.signals;
            fills += r.fills;
            wins += r.hitRate === null ? 0 : Math.round(r.hitRate * r.fills);
            rs.push(...r.outcomeRs);
        }
        const ci = meanCi(rs, seed + rows.length * 7);
        rows.push({ id: lane.id, signals, fills, hitRate: fills ? wins / fills : null, meanR: meanOf(rs), ci: ci.ci });
    }
    const base = rows[0];
    for (const r of rows) {
        console.log(`  ${r.id.padEnd(18)} ${String(r.signals).padStart(5)} entries, ${String(r.fills).padStart(5)} fills, hit ${pct(r.hitRate)}, net R/fill ${fmt(r.meanR)} CI [${fmt(r.ci?.[0])}, ${fmt(r.ci?.[1])}]`);
    }
    // The trial's declared line (benchmarks.md, O-163), judged per window.
    for (const r of rows.slice(1)) {
        const pass = r.fills >= 30 && r.ci && r.ci[0] > 0 && r.meanR !== null && base.meanR !== null && r.meanR > base.meanR;
        r.passesWindow = Boolean(pass);
        console.log(`  ${r.id} lane line on this window → ${pass ? 'PASSES' : 'FAILS'}: ${r.fills} fills (needs ≥ 30), CI low ${fmt(r.ci?.[0])} (needs > 0), mean ${fmt(r.meanR)} vs baseline ${fmt(base.meanR)}`);
    }
    report.push({ section: 'lanes', rows });
};

const runDigest = (m, seed, report) => {
    console.log('\n[digest] synthetic desk conversations (one bulky read + one decision per turn), compacted to 35%, 15% and 8% of their size');
    const rows = [];
    for (const turns of [24, 48]) {
        const conv = m.hb.syntheticConversation(turns, seed + turns);
        const before = m.cc.estimateMessagesTokens(conv.messages);
        for (const frac of [0.35, 0.15, 0.08]) {
            const ceilingTokens = Math.round(before * frac);
            const out = {};
            for (const digest of [true, false]) {
                m.cc.resetCompactResultCache();
                const r = m.cc.compactMessages({ messages: conv.messages, ceilingTokens, digest });
                // The digest's own tokens: the prefix it put on the first user turn.
                const carrier = r.messages.find(x => x.role === 'user' && typeof x.content === 'string' && x.content.includes('EARLIER IN THIS CONVERSATION'));
                const original = carrier ? conv.messages.find(x => x.role === 'user' && typeof x.content === 'string' && carrier.content.endsWith(x.content)) : null;
                const digestText = carrier ? carrier.content.slice(0, carrier.content.length - (original ? original.content.length : 0)) : '';
                out[digest ? 'on' : 'off'] = {
                    digestTokens: digestText ? m.cc.estimateMessagesTokens([{ role: 'user', content: digestText }]) : 0,
                    survival: m.hb.factSurvival(r.messages, conv.facts),
                    after: r.afterTokens,
                    dropped: r.actions.filter(a => a.kind === 'turn-drop').length,
                    stillOver: r.stillOver,
                };
            }
            const overhead = out.on.digestTokens / ceilingTokens;
            rows.push({ turns, frac, ceilingTokens, ...out, overhead });
            console.log(`  ${turns} turns at ${pct(frac)} (ceiling ${ceilingTokens} tokens): decisions kept ${pct(out.on.survival)} with the digest vs ${pct(out.off.survival)} without; groups dropped ${out.on.dropped} vs ${out.off.dropped}; digest costs ${pct(overhead)} of the ceiling${out.on.stillOver || out.off.stillOver ? `; STILL OVER ${out.on.stillOver}/${out.off.stillOver}` : ''}`);
        }
    }
    // Judged only where compaction actually dropped turns: elsewhere the
    // payload stubs did the work and the digest has nothing to carry.
    const judged = rows.filter(r => r.off.dropped > 0 && r.on.stillOver === 0);
    const gain = meanOf(judged.map(r => r.on.survival - r.off.survival));
    const cost = meanOf(judged.map(r => r.overhead));
    const verdict = judged.length === 0 ? 'CANNOT TELL — no compaction dropped a turn'
        : gain >= 0.25 && cost <= 0.1 ? `KEEP — where turns were dropped, +${pct(gain)} of decisions survive for ${pct(cost)} of the ceiling`
            : gain < 0.25 ? `CUT or ENHANCE — where turns were dropped, only +${pct(gain)} of decisions survive (line: +25%)`
                : `ENHANCE — the digest costs ${pct(cost)} of the ceiling (line: 10%)`;
    console.log(`  → ${verdict} (judged on ${judged.length} of ${rows.length} compaction(s))`);
    report.push({ section: 'digest', rows, gain, cost, verdict });
};

const main = async () => {
    const args = ab.parseArgs(process.argv.slice(2));
    const only = args.only ? String(args.only).split(',').map(s => s.trim()).filter(Boolean) : SECTIONS;
    const bad = only.filter(s => !SECTIONS.includes(s));
    if (bad.length) { console.error(`harness-benchmark: unknown section(s) ${bad.join(', ')} — use ${SECTIONS.join(', ')}`); process.exit(1); }
    const days = Math.max(14, Math.min(120, Number(args.days) || 45));
    const seed = Number(args.seed) || 20261203;
    let anchorMs = Date.now();
    if (args.anchor !== undefined) {
        const parsed = /^\d+$/.test(String(args.anchor)) ? Number(args.anchor) : Date.parse(args.anchor);
        if (!Number.isFinite(parsed)) { console.error(`harness-benchmark: --anchor needs an ISO date or epoch ms, got "${args.anchor}"`); process.exit(1); }
        anchorMs = parsed;
    }
    const m = ab.loadModules([
        `export * as rb from './src/services/learning/recallBenchmarkCore';`,
        `export * as cb from './src/services/learning/caseBook';`,
        `export * as hb from './src/services/learning/harnessBenchCore';`,
        `export * as tc from './src/services/trade/triggerCore';`,
        `export * as cc from './src/services/providers/contextCompact';`,
        `export * as bl from './src/services/signals/baselineLane';`,
        `export * as cl from './src/services/signals/candidateLanes';`,
        `export * as ac from './src/services/learning/caseBookArchiveCore';`,
    ]);
    installStorage();
    const end = Math.floor(anchorMs / HOUR) * HOUR;
    const start = end - days * DAY;
    console.log(`harness-benchmark: sections ${only.join(', ')}; ${days} days to ${new Date(end).toISOString().slice(0, 16)}; seed ${seed}${args.backup ? `; backup ${path.basename(String(args.backup))}` : ''}`);
    console.log('  every keep/cut line below is pre-declared in docs/engineering/benchmarks.md');

    const report = [];
    const needTape = only.some(s => s === 'triggers' || s === 'lanes' || ((s === 'recall' || s === 'rules') && !args['backup-only']));
    const tapes = {};
    if (needTape) {
        for (const symbol of SYMBOLS) {
            try {
                tapes[symbol] = {
                    h1: await pagedTape(m, symbol, '1h', start - 5 * DAY, end),
                    m5: await pagedTape(m, symbol, '5m', start, end),
                };
            } catch (e) {
                console.log(`  ⚠ ${symbol}: tape fetch failed (${e.message}) — left out`);
            }
        }
        console.log(`  tapes: ${Object.entries(tapes).map(([s, t]) => `${s} ${t.h1.length}×1h/${t.m5.length}×5m`).join(', ')}`);
    }

    const streams = [];
    if ((only.includes('recall') || only.includes('rules')) && !args['backup-only']) {
        streams.push({ label: 'stand-in (mechanism check, not evidence)', stream: standInStream(m, tapes, start, end) });
    }
    if (args.backup && (only.includes('recall') || only.includes('rules'))) {
        try {
            const b = await backupStream(m, String(args.backup));
            const graded = b.stream.filter(s => s.case.worked !== null).length;
            streams.push({ label: `owner backup (${graded} graded case(s)) — EVIDENCE`, stream: b.stream });
        } catch (e) {
            console.log(`  ⚠ backup could not be read (${e.message})`);
        }
    }
    for (const s of streams) {
        if (only.includes('recall')) runRecall(m, s.label, s.stream, seed, report);
        if (only.includes('rules')) runRules(m, s.label, s.stream, seed, report);
    }
    if (only.includes('triggers')) runTriggers(m, tapes, start, end, seed, report);
    if (only.includes('lanes')) runLanes(m, tapes, seed, report);
    if (only.includes('digest')) runDigest(m, seed, report);

    const dir = path.join(ROOT, '.probe-artifacts');
    const file = path.join(dir, `harness-bench-${Date.now()}.json`);
    try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ kind: 'harness-benchmark', seed, days, anchor: new Date(end).toISOString(), anchorIsDefault: args.anchor === undefined, sections: only, report }, null, 1));
        console.log(`\nartifact: ${path.relative(ROOT, file)}`);
    } catch { /* best effort */ }
};

if (require.main === module) {
    main().catch((e) => {
        console.error(`harness-benchmark failed: ${e instanceof Error ? e.stack : String(e)}`);
        process.exit(1);
    });
}
