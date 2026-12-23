/**
 * candidateLog — the scheduled candidate scan (O-51) records the head of the
 * ranking, grades each row on what price did in the named direction, and
 * reports whether the score has ever separated outcomes. Driven with injected
 * deps: no network, no clock.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installStorageShim } from './helpers/testEnvironment';

installStorageShim();

const cl = await import('../src/services/signals/candidateLog');
const H = 60 * 60 * 1000;

const ranked = (n: number, score = 5) => Array.from({ length: n }, (_, i) => ({
    symbol: `C${i}USDT`, direction: (i % 2 ? 'short' : 'long') as 'long' | 'short', score,
    reasons: ['setup agrees', 'regime agrees', 'trigger fresh', 'extra'], price: 100,
    change24h: 0, rsi14: 50, regime: 'up' as const, edge: '', setups: [], quoteVolume: 1,
}));

test('picks only the head of the ranking, with clipped reasons', () => {
    const rows = cl.pickCandidates(ranked(8), 1_000);
    assert.equal(rows.length, cl.CANDIDATES_PER_SCAN);
    assert.equal(rows[0].why.length, 3);
    assert.equal(rows[0].symbol, 'C0USDT');
});

test('the move is signed by direction and refuses a bar far past the horizon', () => {
    const candles = [{ time: 4 * H, close: 110 }, { time: 24 * H, close: 90 }];
    assert.equal(cl.directionalMovePct({ px: 100, dir: 'long' }, candles, 4 * H), 10);
    assert.equal(cl.directionalMovePct({ px: 100, dir: 'short' }, candles, 4 * H), -10);
    assert.equal(cl.directionalMovePct({ px: 100, dir: 'short' }, candles, 24 * H), 10);
    // The only bar is two days late — a 24h grade must not read it.
    assert.equal(cl.directionalMovePct({ px: 100, dir: 'long' }, [{ time: 72 * H, close: 150 }], 24 * H), null);
});

test('a cycle scans when due, grades later, and stays quiet in between', async () => {
    const user = 'cand-test';
    let t = 10 * 24 * H;
    let scans = 0;
    const deps = {
        now: () => t,
        paused: () => false,
        scan: async () => { scans += 1; return { ranked: ranked(3), universeFailed: false }; },
        fetchCandles: async (_s: string, since: number) => [{ time: since + 4 * H, close: 102 }, { time: since + 24 * H, close: 105 }],
    };
    const first = await cl.runCandidateCycle(deps, user);
    assert.deepEqual([first.scanned, first.recorded], [true, 3]);

    t += H; // not due to scan, nothing due to grade
    const quiet = await cl.runCandidateCycle(deps, user);
    assert.equal(quiet.skipped, 'not_due');
    assert.equal(scans, 1);

    t += 25 * H; // both horizons' bars have closed, and the scan clock has elapsed
    const later = await cl.runCandidateCycle(deps, user);
    assert.equal(later.graded, 3);
    const rows = cl.readCandidates(user);
    const longRow = rows.find(r => r.dir === 'long' && r.r24h !== undefined)!;
    assert.equal(longRow.r4h, 2);
    assert.equal(longRow.r24h, 5);
    assert.equal(rows.find(r => r.dir === 'short' && r.r24h !== undefined)!.r24h, -5);
});

test('a scan off the hour waits for its grading bar to close, and is not graded null for good', async () => {
    const user = 'cand-off-hour';
    const scannedAt = 10 * 24 * H + H / 3; // twenty past the hour
    let t = scannedAt;
    const deps = {
        now: () => t,
        paused: () => false,
        scan: async () => ({ ranked: ranked(1), universeFailed: false }),
        // The tape as the exchange gives it: hourly bars, the last one still open at a wild price.
        fetchCandles: async (_s: string, since: number) => {
            const out: { time: number; close: number }[] = [];
            for (let open = Math.ceil(since / H) * H; open <= t; open += H) out.push({ time: open, close: open + H <= t ? 102 : 999 });
            return out;
        },
    };
    await cl.runCandidateCycle(deps, user);
    const grade = (): number | null | undefined => cl.readCandidates(user).find(r => r.at === scannedAt)?.r4h;

    for (const wait of [4 * H + 60_000, 5 * H]) { // no bar has opened after the horizon; then it is open
        t = scannedAt + wait;
        await cl.runCandidateCycle(deps, user);
        assert.equal(grade(), undefined, `still waiting ${wait / H} h after the scan`);
    }
    t = scannedAt + 6 * H;
    await cl.runCandidateCycle(deps, user);
    assert.equal(Math.abs(grade() ?? NaN), 2, 'the closed bar grades it');
});

test('paused autonomy and a blind universe write nothing', async () => {
    const user = 'cand-test-2';
    const base = { now: () => 10 * 24 * H, fetchCandles: async () => [] };
    assert.equal((await cl.runCandidateCycle({ ...base, paused: () => true, scan: async () => ({ ranked: ranked(3), universeFailed: false }) }, user)).skipped, 'paused');
    assert.equal((await cl.runCandidateCycle({ ...base, paused: () => false, scan: async () => ({ ranked: [], universeFailed: true }) }, user)).skipped, 'universe_failed');
    assert.equal(cl.readCandidates(user).length, 0);
});

test('the scorecard stays "thin" until enough rows are graded, then reads the bands', () => {
    const mk = (score: number, r24h: number, i: number) => ({ id: `x${i}`, at: i, symbol: 'X', dir: 'long' as const, score, why: [], px: 1, r4h: 0, r24h });
    const thin = cl.candidateScorecard([mk(3, 1, 0), mk(8, 2, 1)]);
    assert.equal(thin.verdict, 'thin');
    const rows = [
        ...Array.from({ length: 20 }, (_, i) => mk(3, -0.5, i)),
        ...Array.from({ length: 20 }, (_, i) => mk(8, 1.5, 100 + i)),
    ];
    const card = cl.candidateScorecard(rows);
    assert.equal(card.verdict, 'score_tracks');
    assert.match(cl.candidateScorecardLine(card), /higher scores have moved further/);
});

test('pruning drops rows past 365 days and holds the byte cap, oldest first', () => {
    const now = 400 * 24 * H;
    const rows = [
        { id: 'old', at: now - 366 * 24 * H, symbol: 'A', dir: 'long' as const, score: 3, why: [], px: 1 },
        ...Array.from({ length: 50 }, (_, i) => ({ id: `n${i}`, at: now - i, symbol: 'B', dir: 'long' as const, score: 3, why: ['x'.repeat(50)], px: 1 })),
    ];
    const pruned = cl.pruneCandidates(rows, now, 2_000);
    assert.ok(!pruned.some(r => r.id === 'old'));
    assert.ok(JSON.stringify(pruned).length <= 2_000);
    assert.equal(pruned[pruned.length - 1].id, 'n0'); // newest kept
});
