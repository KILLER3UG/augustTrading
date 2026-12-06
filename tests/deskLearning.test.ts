/**
 * deskRules + deskReview — the desk reviews its graded record (model) and
 * shadow-tests the rules it writes (code). Steps 3 and 4 of the learning plan.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const g = globalThis as unknown as Record<string, unknown>;
if (!g.localStorage) {
    const backing = new Map<string, string>();
    g.localStorage = {
        getItem: (k: string) => (backing.has(k) ? backing.get(k) as string : null),
        setItem: (k: string, v: string) => { backing.set(k, String(v)); },
        removeItem: (k: string) => { backing.delete(k); },
        clear: () => backing.clear(),
        key: (i: number) => Array.from(backing.keys())[i] ?? null,
        get length() { return backing.size; },
    };
}

const rules = await import('../src/services/learning/deskRules');
const review = await import('../src/services/learning/deskReview');
type TradeCase = import('../src/services/learning/caseBook').TradeCase;
const H = 3_600_000;
const D = 24 * H;
const T0 = Date.UTC(2026, 10, 1);

let seq = 0;
const mk = (over: Partial<TradeCase>): TradeCase => ({
    id: `c${seq += 1}`, kind: 'signal', coin: 'SOL', dir: 'long', at: T0,
    situation: { regime: 'range', session: 'Asia' }, r: -1, movePct: null, worked: false, note: 'n', ...over,
});

test('wilson bounds: 0/8 clears the skip bar, 1/8 does not; 8/8 clears the take bar', () => {
    assert.ok(rules.wilson(0, 8).upper < rules.SKIP_ADOPT_UPPER);
    assert.ok(rules.wilson(1, 8).upper > rules.SKIP_ADOPT_UPPER);
    assert.ok(rules.wilson(8, 8).lower > rules.TAKE_ADOPT_LOWER);
    assert.ok(rules.wilson(7, 8).lower < rules.TAKE_ADOPT_LOWER);
});

test('a skip rule is graded FORWARD only, adopted on evidence, retired when the edge flips', () => {
    const user = 'rules-user';
    const res = rules.proposeDeskRule({ situation: 'long · range · Asia', action: 'skip', why: 'chop eats longs' }, user, T0);
    assert.ok(res.ok);
    // Duplicate and opposite proposals are refused, with the reason.
    const dup = rules.proposeDeskRule({ situation: 'long · range · Asia', action: 'take', why: 'x' }, user, T0);
    assert.equal(dup.ok, false);

    // Ten failures BEFORE the rule existed do not count.
    const before = Array.from({ length: 10 }, () => mk({ at: T0 - D }));
    assert.equal(rules.advanceDeskRules(before, user, T0 + D).length, 0);
    assert.equal(rules.readDeskRules(user)[0].n, 0);

    // Eight forward failures (a playbook-tagged one counts too) adopt it.
    const fwd = Array.from({ length: 8 }, (_, i) => mk({ at: T0 + (i + 1) * H, situation: { regime: 'range', session: 'Asia', ...(i === 0 ? { playbook: 'range-fade' } : {}) } }));
    const t1 = rules.advanceDeskRules([...before, ...fwd], user, T0 + 2 * D);
    assert.equal(t1.length, 1);
    assert.equal(t1[0].to, 'adopted');
    assert.equal(rules.adoptedRulesFor({ dir: 'long', situation: { regime: 'range', session: 'Asia', playbook: 'x' } }, user).length, 1);
    assert.equal(rules.adoptedRulesFor({ dir: 'short', situation: { regime: 'range', session: 'Asia' } }, user).length, 0);

    // After adoption the situation starts working: the rule is unlearned.
    const adoptedAt = T0 + 2 * D;
    const flip = Array.from({ length: 10 }, (_, i) => mk({ at: adoptedAt + (i + 1) * H, worked: true, r: 1.5 }));
    const t2 = rules.advanceDeskRules([...before, ...fwd, ...flip], user, T0 + 4 * D);
    assert.equal(t2[0]?.to, 'retired');
    assert.match(t2[0].reason, /flipped/);
});

test('a shadow rule nobody tests expires; the trader veto retires a live rule', () => {
    const user = 'rules-user-2';
    const a = rules.proposeDeskRule({ situation: 'short · up · London', action: 'skip', why: 'fading strength' }, user, T0);
    const b = rules.proposeDeskRule({ situation: 'long · up · London', action: 'take', why: 'trend' }, user, T0);
    assert.ok(a.ok && b.ok);
    const t = rules.advanceDeskRules([mk({ at: T0 + H, dir: 'short', situation: { regime: 'up', session: 'London' } })], user, T0 + 31 * D);
    assert.equal(t.length, 2);
    assert.ok(t.every(x => x.to === 'retired' && /untested/.test(x.reason)));
    const c = rules.proposeDeskRule({ situation: 'long · down · NewYork', action: 'skip', why: 'x' }, user, T0);
    assert.ok(c.ok);
    if (!c.ok) return;
    assert.equal(rules.retireDeskRule(c.rule.id, 'trader says no', user)?.status, 'retired');
    assert.equal(rules.retireDeskRule(c.rule.id, 'again', user), null);
});

test('review: due rules, validated reply, lessons pinned to table rows, knowledge block', async () => {
    const user = 'review-user';
    const now = T0 + 10 * D;
    const cases = [
        ...Array.from({ length: 6 }, (_, i) => mk({ at: now - (i + 1) * H, coin: 'ETH' })),
        ...Array.from({ length: 4 }, (_, i) => mk({ at: now - (i + 1) * H, dir: 'short', situation: { regime: 'down', session: 'London' }, worked: true, r: 1.2 })),
    ];
    assert.equal(review.reviewDue(review.readDeskReview(user), cases, now), 'weekly');

    let seenPacket = '';
    const reply = JSON.stringify({
        note: 'Range longs in Asia keep failing; down-trend shorts in London work.',
        lessons: [
            { situation: 'long · range · Asia', lesson: 'Do not buy the middle of an Asia range; wait for the sweep of the low.' },
            { situation: 'long · nowhere · Mars', lesson: 'An invented situation the table never graded.' },
        ],
        rules: [
            { situation: 'long · range · Asia', action: 'skip', why: '0/6 in the window' },
            { situation: 'short · down · London', action: 'take', why: '4/4' },
            { situation: 'long · range · Asia', action: 'take', why: 'third is over the weekly cap' },
        ],
        retire: [],
    });
    const out = await review.runDeskLearningPass(user, now, {
        cases,
        complete: async (packet) => { seenPacket = packet; return `Here you go:\n${reply}`; },
    });
    assert.ok(out.review);
    assert.match(seenPacket, /SITUATION TABLE/);
    assert.match(seenPacket, /"long · range · Asia": n=6, worked 0\/6/);
    assert.equal(out.review.kind, 'weekly');
    assert.equal(out.review.lessons, 1, 'the invented situation is dropped');
    assert.equal(out.review.rules.length, 2);
    assert.ok(out.review.dropped.some(d => /Mars/.test(d)));
    const env = review.readDeskReview(user);
    assert.equal(env.lessons[0].n, 6, 'counts come from the table, not the reply');
    assert.equal(env.lessons[0].worked, 0);

    // Not due again right away.
    const again = await review.runDeskLearningPass(user, now + H, { cases, complete: async () => reply });
    assert.equal(again.skipped, 'not_due');

    const block = review.deskKnowledgeBlock(user, now + H);
    assert.match(block, /WHAT YOUR RECORD TAUGHT YOU/);
    assert.match(block, /Latest weekly review/);
    assert.match(block, /Asia range/);
    assert.match(block, /2 rule\(s\) in shadow test/);
    // A stale note drops out; lessons stay.
    const later = review.deskKnowledgeBlock(user, now + 3 * D);
    assert.doesNotMatch(later, /Latest weekly review/);
    assert.match(later, /Lessons from your graded record/);
    assert.equal(review.deskKnowledgeBlock('nobody-here', now), '');
});

test('an unparseable reply writes nothing and does not stamp the review', async () => {
    const user = 'review-user-2';
    const now = T0 + 10 * D;
    const cases = Array.from({ length: 4 }, (_, i) => mk({ at: now - (i + 1) * H }));
    const out = await review.runDeskLearningPass(user, now, { cases, complete: async () => 'I cannot help with that.' });
    assert.equal(out.skipped, 'unparseable');
    assert.equal(review.readDeskReview(user).lastDailyAt, 0);
    // ...and backs off rather than spending a call on every sweep.
    const retry = await review.runDeskLearningPass(user, now + 15 * 60_000, { cases, complete: async () => '{}' });
    assert.equal(retry.skipped, 'cooldown');
});

test('O-157: a skip rule is judged on expectancy — a 40% hitter at +2R is not skipped, a losing one is', () => {
    const user = 'rules-expectancy';
    const a = rules.proposeDeskRule({ situation: 'long · range · Asia', action: 'skip', why: 'low hit rate' }, user, T0);
    const b = rules.proposeDeskRule({ situation: 'short · down · London', action: 'skip', why: 'loses' }, user, T0);
    assert.ok(a.ok && b.ok);
    // 20 forward cases at 40% hit, +2R winners / −1R losers: avg +0.2R. The
    // old hit-rate gate (Wilson upper < 0.45) would have adopted a skip on
    // a profitable situation once the sample grew; expectancy refuses it.
    const profitable = Array.from({ length: 20 }, (_, i) => mk({ at: T0 + (i + 1) * H, worked: i % 5 < 2, r: i % 5 < 2 ? 2 : -1 }));
    // 30 forward cases at 20% hit with 1.5R winners: avg −0.5R, bound under 0 —
    // a real skip. (12 such cases would NOT be enough: the t-bound is honest.)
    const losing = Array.from({ length: 30 }, (_, i) => mk({ at: T0 + (i + 1) * H, dir: 'short', situation: { regime: 'down', session: 'London' }, worked: i % 5 === 0, r: i % 5 === 0 ? 1.5 : -1 }));
    const t = rules.advanceDeskRules([...profitable, ...losing], user, T0 + 3 * D);
    const byId = new Map(t.map(x => [x.rule.situation, x]));
    assert.notEqual(byId.get('long · range · Asia')?.to, 'adopted', 'a profitable situation is never adopted as a skip');
    assert.equal(byId.get('short · down · London')?.to, 'adopted');
    assert.match(byId.get('short · down · London')!.reason, /avg -0\.50R over 30/);
    assert.ok(rules.tCrit95(7) > 2.3 && rules.tCrit95(100) === 1.96);
});

test('cases without an R fall back to the hit-rate bound', () => {
    const user = 'rules-hit-fallback';
    const p = rules.proposeDeskRule({ situation: 'long · up · NewYork', action: 'skip', why: 'scanner picks fail' }, user, T0);
    assert.ok(p.ok);
    const picks = Array.from({ length: 10 }, (_, i) => mk({ at: T0 + (i + 1) * H, kind: 'candidate', situation: { regime: 'up', session: 'NewYork' }, r: null, movePct: -0.8, worked: false }));
    const t = rules.advanceDeskRules(picks, user, T0 + D);
    assert.equal(t[0]?.to, 'adopted');
    assert.match(t[0].reason, /0\/10 worked/);
});
