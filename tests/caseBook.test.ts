/**
 * caseBook + declineGrading + the recall hold — the "record everything, grade
 * in code, recall before deciding" loop (steps 1 and 2 of the learning plan).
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

const cb = await import('../src/services/learning/caseBook');
const dg = await import('../src/services/learning/declineGrading');
const { resolveSignal } = await import('../src/services/signals/signalResolver');
const H = 60 * 60 * 1000;
const M5 = 5 * 60 * 1000;

test('regimes from every vocabulary fold onto up/down/range', () => {
    assert.equal(cb.normaliseRegime('bull'), 'up');
    assert.equal(cb.normaliseRegime('down'), 'down');
    assert.equal(cb.normaliseRegime('Choppy range'), 'range');
    assert.equal(cb.normaliseRegime('neutral'), 'range');
    assert.equal(cb.normaliseRegime(''), undefined);
    assert.equal(cb.coinOf('btcusdt'), 'BTC');
    assert.equal(cb.coinOf('ETH-USDT-SWAP'), 'ETH');
});

const mkCase = (over: Partial<import('../src/services/learning/caseBook').TradeCase>) => ({
    id: Math.random().toString(36), kind: 'signal' as const, coin: 'SOL', dir: 'long' as const, at: 1,
    situation: { regime: 'range' as const, session: 'Asia' as const }, r: -1, movePct: null, worked: false, note: 'n', ...over,
});

test('similarity: direction is a hard filter; coin, playbook and regime carry the weight', () => {
    const q = { coin: 'SOLUSDT', dir: 'long' as const, situation: { regime: 'range' as const, session: 'Asia' as const } };
    assert.equal(cb.caseSimilarity(mkCase({ dir: 'short' }), q), -1);
    assert.equal(cb.caseSimilarity(mkCase({}), q), 3 + 2 + 1);
    // Another coin, other regime: session alone is not "been here before".
    assert.ok(cb.caseSimilarity(mkCase({ coin: 'BTC', situation: { regime: 'up', session: 'Asia' } }), q) < cb.MIN_SIMILARITY);
});

test('recall summarises the matched cases and names the closest three', () => {
    const cases = [mkCase({ r: -1 }), mkCase({ r: -0.8 }), mkCase({ r: 2, worked: true }), mkCase({ coin: 'BTC', situation: {} })];
    const q = { coin: 'SOL', dir: 'long' as const, situation: { regime: 'range' as const, session: 'Asia' as const } };
    const s = cb.similarCases(cases, q);
    assert.equal(s.n, 3);
    assert.equal(s.worked, 1);
    assert.equal(s.avgR, 0.07);
    const block = cb.recallBlock(q, s);
    assert.match(block, /3 similar case\(s\), 1 went the called way/);
    assert.equal((block.match(/^- /gm) ?? []).length, 3);
});

test('O-154: the record is read against the base rate, and noise is called noise', () => {
    // 20 SOL longs in range/Asia (10 worked) + 20 BTC longs elsewhere (10 worked): base 50%.
    const sol = Array.from({ length: 20 }, (_, i) => mkCase({ worked: i < 10, r: i < 10 ? 1 : -1 }));
    const btc = Array.from({ length: 20 }, (_, i) => mkCase({ coin: 'BTC', situation: {}, worked: i < 10, r: i < 10 ? 1 : -1 }));
    const q = { coin: 'SOL', dir: 'long' as const, situation: { regime: 'range' as const, session: 'Asia' as const } };
    const s = cb.similarCases([...sol, ...btc], q);
    assert.deepEqual(s.base, { worked: 20, n: 40 });
    const block = cb.recallBlock(q, s);
    assert.match(block, /Base rate: 20\/40 \(50%\) of all your graded long calls/);
    assert.match(block, /within noise of that, so it is not evidence either way/);

    // A record that really differs: 20/20 worked against a 0/40 elsewhere.
    const solWin = Array.from({ length: 20 }, () => mkCase({ worked: true, r: 1 }));
    const btcLose = Array.from({ length: 40 }, () => mkCase({ coin: 'BTC', situation: {}, worked: false }));
    const s2 = cb.similarCases([...solWin, ...btcLose], q);
    assert.ok(cb.recordDiffersFromBase({ worked: s2.worked, n: s2.n }, s2.base));
    assert.doesNotMatch(cb.recallBlock(q, s2), /within noise/);

    // Under 5 graded calls in the direction there is no base rate to quote.
    const thin = cb.similarCases([mkCase({}), mkCase({}), mkCase({})], q);
    assert.doesNotMatch(cb.recallBlock(q, thin), /Base rate/);
});

test('O-154: the shrunk rate sits between the record and the base rate', () => {
    const p = cb.shrunkRecordRate({ worked: 3, n: 3 }, { worked: 48, n: 98 });
    assert.ok(p > 0.5 && p < 0.65, `3/3 against a 49% base shrinks to ${p}`);
    assert.equal(cb.RECALL_SHRINK_PRIOR, 10);
});

test('the situation table drops anecdotes (fewer than 4 cases)', () => {
    const rows = cb.situationTable([...Array.from({ length: 5 }, () => mkCase({})), mkCase({ dir: 'short' })]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].n, 5);
});

const candlesFrom = (startMs: number, closes: number[]) => closes.map((c, i) => ({
    time: startMs + i * M5, open: i === 0 ? closes[0] : closes[i - 1], high: Math.max(c, i === 0 ? c : closes[i - 1]) + 0.01,
    low: Math.min(c, i === 0 ? c : closes[i - 1]) - 0.01, close: c, volume: 1,
}));

test('a bracketed skip runs through the signal resolver: a skipped winner is a cost', () => {
    const t0 = Date.UTC(2026, 10, 1, 2);
    const decline = {
        id: 'd1', symbol: 'SOLUSDT', direction: 'Long' as const, reason: 'chop', entry: 100, stopLoss: 98, takeProfits: [104],
        source: 'desk' as const, createdAt: new Date(t0).toISOString(),
    };
    // Price walks from 100 to 105 over the window: the target fills.
    const closes = Array.from({ length: 160 }, (_, i) => 100 + Math.min(5, i * 0.05));
    const grade = dg.gradeDecline(decline, candlesFrom(t0, closes), resolveSignal, t0 + 13 * H);
    assert.ok(grade);
    assert.equal(grade.kind, 'bracket');
    assert.equal(grade.outcome, 'would_win');
    assert.equal(grade.verdict, 'skip_cost');
    assert.ok((grade.r ?? 0) > 0);
});

test('a level-less skip is graded on the move in its direction; Neutral is ungradable', () => {
    const t0 = Date.UTC(2026, 10, 1, 2);
    const short = { id: 'd2', symbol: 'ETHUSDT', direction: 'Short' as const, reason: 'no edge', source: 'desk' as const, createdAt: new Date(t0).toISOString() };
    const falling = Array.from({ length: 150 }, (_, i) => 100 - i * 0.02); // -3% over the window
    const g1 = dg.gradeDecline(short, candlesFrom(t0, falling), resolveSignal, t0 + 13 * H);
    assert.equal(g1?.kind, 'move');
    assert.ok((g1?.movePct ?? 0) > 2);
    assert.equal(g1?.verdict, 'skip_cost');
    // A feed that stops early grades nothing (retried later).
    assert.equal(dg.gradeDecline(short, candlesFrom(t0, falling.slice(0, 40)), resolveSignal, t0 + 13 * H), null);
    const neutral = { ...short, id: 'd3', direction: 'Neutral' as const };
    assert.equal(dg.gradeDecline(neutral, [], resolveSignal, t0 + 13 * H)?.verdict, 'ungradable');
    assert.equal(dg.declineDue(short, t0 + 11 * H), false);
    assert.equal(dg.declineDue(short, t0 + 12 * H), true);
});

test('graded skips become cases; a skipped winner reads as "worked"', () => {
    const cases = cb.casesFromDeclines([
        { id: 'a', symbol: 'SOLUSDT', direction: 'Long', reason: 'r', source: 'desk', createdAt: '2026-11-01T02:00:00Z', regime: 'bear', grade: { at: 1, kind: 'bracket', verdict: 'skip_cost', outcome: 'would_win', r: 1.8 } },
        { id: 'b', symbol: 'SOLUSDT', direction: 'Long', reason: 'r', source: 'desk', createdAt: '2026-11-01T02:00:00Z', grade: { at: 1, kind: 'move', verdict: 'ungradable' } },
        { id: 'c', symbol: 'SOLUSDT', direction: 'Long', reason: 'r', source: 'desk', createdAt: '2026-11-01T02:00:00Z' },
    ]);
    assert.equal(cases.length, 1);
    assert.equal(cases[0].worked, true);
    assert.equal(cases[0].situation.regime, 'down');
    assert.equal(cases[0].situation.session, 'Asia');
});

test('the recall hold fires on an evidence-separated bucket, not on small or base-rate noise', async (t) => {
    const user = 'recall-user';
    // Tests share one process: put the active user back for the next file.
    const previousUser = localStorage.getItem('last_active_user');
    t.after(() => {
        if (previousUser === null) localStorage.removeItem('last_active_user');
        else localStorage.setItem('last_active_user', previousUser);
    });
    localStorage.setItem('last_active_user', user);
    const { recallHoldFor } = await import('../src/services/analysis/DeskToolsService');
    const { recordDecline, writeDeclineGrades, listDeclines } = await import('../src/services/trade/declineLog');
    // The ARBUSDT/Asia bucket: 8 similar declines, 7 of them graded skip_cost
    // (the skipped long WOULD have worked). A noisy 3-case bucket no longer
    // clears RECALL_HOLD_MIN_CASES, and the base rate needs a wider book.
    const arbs = Array.from({ length: 8 }, (_, i) =>
        recordDecline({ symbol: 'ARBUSDT', direction: 'Long', reason: `skip ${i}`, session: 'Asia', source: 'desk' }, user)!.id);
    // 20 unrelated long declines (another coin, another session) that all cost
    // the skip — the direction base rate the bucket must separate FROM.
    const others = Array.from({ length: 20 }, (_, i) =>
        recordDecline({ symbol: 'BTCUSDT', direction: 'Long', reason: `other ${i}`, session: 'NewYork', source: 'desk' }, user)!.id);
    type Grade = { at: number; kind: 'move'; verdict: 'skip_cost' | 'skip_right'; movePct: number };
    const grades = new Map<string, Grade>([
        ...arbs.map((id, i): [string, Grade] => [id, { at: 1, kind: 'move', verdict: i < 7 ? 'skip_cost' : 'skip_right', movePct: 1.2 }]),
        ...others.map((id): [string, Grade] => [id, { at: 1, kind: 'move', verdict: 'skip_right', movePct: -1.2 }]),
    ]);
    assert.ok(writeDeclineGrades(grades, user));

    const { getActiveUsername } = await import('../src/utils/activeUser');
    assert.equal(getActiveUsername(), user, 'the hold reads the active user');
    const shown = new Set<string>();
    const call = { id: 'c1', name: 'emit_signal', arguments: { coin: 'ARBUSDT', direction: 'Long', entry: 1, stop: 0.9, target: 1.2 } };
    const held = await recallHoldFor(call, 'ARBUSDT', shown, undefined, []);
    assert.ok(held, 'the evidence-separated bucket holds the first call');
    assert.match(held.content, /HELD — emit_signal was NOT executed/);
    assert.match(held.content, /8 similar case\(s\), 7 went the called way/);
    assert.equal(await recallHoldFor({ ...call, id: 'c2' }, 'ARBUSDT', shown, undefined, []), null, 'the re-issued call runs');
    assert.equal(await recallHoldFor({ ...call, id: 'c3', arguments: { ...call.arguments, direction: 'Neutral' } }, 'ARBUSDT', new Set(), undefined, []), null);
});
