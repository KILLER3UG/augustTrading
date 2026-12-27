#!/usr/bin/env node
/**
 * usage-benchmark — what the trader actually USES, read from an exported
 * backup (`npm run bench:usage -- --backup <file>`).
 *
 * Some harness features have no replayable outcome: a tap on a suggested next
 * step, or the trader answering a trigger's wake, happens in a live session.
 * The app counts those locally (services/learning/featureUsage.ts — never sent
 * anywhere; it travels only inside the trader's own backup). This script reads
 * the counters and the learning stores out of a backup and applies the keep /
 * cut lines that `usageReport.ts › usageReport` fixes (documented in
 * docs/engineering/benchmarks.md).
 *
 *   --backup <file>   an exported August backup (Settings → Backup)
 *   --days <n>        window, default 30
 */
'use strict';

const fs = require('fs');
const path = require('path');
const ab = require('./ablation.cjs');

const DAY = 86_400_000;

const main = async () => {
    const args = ab.parseArgs(process.argv.slice(2));
    if (!args.backup) {
        console.error('usage-benchmark: pass --backup <file> (export one from Settings → Backup).');
        process.exit(1);
    }
    const days = Math.max(1, Number(args.days) || 30);
    const raw = JSON.parse(fs.readFileSync(String(args.backup), 'utf8'));
    const data = raw && typeof raw === 'object' && raw.data && typeof raw.data === 'object' ? raw.data : raw;
    const entries = {};
    for (const [k, v] of Object.entries(data)) entries[k] = typeof v === 'string' ? v : JSON.stringify(v);
    ab.installStorage(entries);
    const usageKey = Object.keys(data).find(k => k.startsWith('feature_usage_v1:'));
    const user = typeof data.last_active_user === 'string' && data.last_active_user
        ? data.last_active_user
        : usageKey ? usageKey.split(':').slice(1).join(':') : 'default';

    const m = ab.loadModules([
        `export * as fu from './src/services/learning/featureUsage';`,
        `export * as ur from './src/services/learning/usageReport';`,
        `export * as dr from './src/services/learning/deskReview/reviewRecord';`,
        `export * as rules from './src/services/learning/deskReview/deskRules';`,
        `export * as gc from './src/services/learning/caseBook/gradedCases';`,
        `export * as sig from './src/services/signals/signalLedger';`,
        `export * as acc from './src/services/signals/signalAccuracy';`,
    ]);
    const env = m.fu.readUsage(user);
    const dayKeys = Object.keys(env.days).sort();
    const newest = dayKeys.length ? Date.parse(`${dayKeys[dayKeys.length - 1]}T00:00:00Z`) : Date.now();
    const since = new Date(newest - (days - 1) * DAY).toISOString().slice(0, 10);
    const t = m.fu.usageTotals(env, since);
    console.log(`usage-benchmark: ${path.basename(String(args.backup))}, user "${user}", ${days} day(s) from ${since}; ${dayKeys.length} day(s) of counters in the backup`);
    if (dayKeys.length === 0) console.log('  (no feature_usage_v1 counters — this backup predates them, or nothing was used yet)');

    console.log('\n── harness features (lines fixed in usageReport.ts › usageReport) ──');
    for (const r of m.ur.usageReport(t)) {
        console.log(`${r.feature.padEnd(22)} ${r.verdict.padEnd(15)} ${r.metric}: ${r.value === null ? '—' : `${Math.round(r.value * 100)}%`} (n=${r.n}) — ${r.why}`);
    }

    console.log('\n── learning loop stores ──');
    const nowMs = newest + DAY;
    const review = m.dr.readDeskReview(user);
    const recent = review.reviews.filter(r => r.at > nowMs - days * DAY);
    console.log(`reviews: ${recent.length} in the window (${recent.filter(r => r.kind === 'weekly').length} weekly); ${review.lessons.length} lesson(s) on file${recent.length === 0 ? ' — NOT RUNNING: check that memory writes are on and the autonomy budget allows background calls' : ''}`);
    const all = m.rules.readDeskRules(user);
    const everAdopted = all.filter(r => r.adoptedAt !== undefined);
    const oldest = all.length ? Math.min(...all.map(r => r.createdAt)) : null;
    const byStatus = all.reduce((acc, r) => { acc[r.status] = (acc[r.status] || 0) + 1; return acc; }, {});
    const retiredWhy = all.filter(r => r.status === 'retired').reduce((acc, r) => { const k = (r.retiredReason || '').split(':')[0]; acc[k] = (acc[k] || 0) + 1; return acc; }, {});
    console.log(`desk rules: ${all.length} on file (${Object.entries(byStatus).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}); ever adopted ${everAdopted.length}; retired as ${Object.entries(retiredWhy).map(([k, v]) => `${k} ×${v}`).join(', ') || '—'}`);
    if (all.length >= 4 && everAdopted.length === 0 && oldest !== null && nowMs - oldest >= 60 * DAY) {
        console.log('  → ENHANCE: 4+ rules proposed over 60+ days and none adopted — the shadow test is not reaching decisions (compare npm run bench:harness -- --only rules --backup <file>)');
    }
    const cases = await m.gc.readAllCases(user);
    const declines = cases.filter(c => c.kind === 'decline');
    const recentDeclines = declines.filter(c => c.at > nowMs - days * DAY);
    console.log(`graded skips: ${recentDeclines.length} in the window (${recentDeclines.filter(c => c.worked).length} would have worked — skips that cost); ${declines.length} on file`);
    // O-08: the desk against a rule with no model, paired call by call on the
    // same tape. The line is declared in docs/engineering/benchmarks.md and in
    // signalAccuracy › compareToRule; this prints it, it does not re-derive it.
    const vs = m.acc.compareToRule(m.sig.readSignals(user));
    const fmt = (x) => (x === null ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(3)}R`);
    console.log('\n── desk vs a fixed rule (O-08: SMA20 cross long, 1:2, same tape) ──');
    console.log(`paired calls ${vs.n} (need ${m.acc.MIN_RULE_PAIRS}); desk ${fmt(vs.modelR)}/call, rule ${fmt(vs.ruleR)}/call, difference ${fmt(vs.diffR)}${vs.ci ? ` (95% CI ${fmt(vs.ci.low)} to ${fmt(vs.ci.high)})` : ''} → ${vs.verdict.toUpperCase()}`);
    if (vs.n === 0) console.log('  (no resolution carries the rule’s R yet — it is recorded on resolutions settled from 2026-12-04 on)');
    console.log(`case book: ${cases.length} graded case(s) — signals ${cases.filter(c => c.kind === 'signal').length}, skips ${declines.length}, scanner picks ${cases.filter(c => c.kind === 'candidate').length}`);
};

if (require.main === module) {
    main().catch((e) => {
        console.error(`usage-benchmark failed: ${e instanceof Error ? e.stack : String(e)}`);
        process.exit(1);
    });
}
