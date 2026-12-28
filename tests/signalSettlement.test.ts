/**
 * Grading open signals: an old one is graded from past prices, one without prices doesn't hold up the others, and a
 * loss counts from when it happened, not from when it was graded.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installStorageShim, installWindowShim } from './helpers/testEnvironment';

installStorageShim();
installWindowShim();

const { appendSignalEvent, foldRefusals, readSignalEvents, readSignals, signalEndedAt, __clearSignalLedgerForTests } = await import('../src/services/signals/signalLedger');
const { emitSignal } = await import('../src/services/signals/emitSignal');
const { settleDueSignals, settleRefusedSignals } = await import('../src/services/signals/settleSignals');
const { __futuresRateLimitTestHooks } = await import('../src/services/analysis/marketData/binanceFetch');

const { getPreferenceObject, setPreferenceObject } = await import('../src/services/infrastructure/PreferencesService');
const { listFinishedTrades } = await import('../src/services/selfMod/promptRevision/finishedTrades');
const { baselineHitRate } = await import('../src/services/selfMod/promptRevision/measure');
const { runPromptRevisionPass } = await import('../src/services/selfMod/promptRevision/pass');

const BAR = 5 * 60_000;
const HOUR = 60 * 60_000;
const USER = 'settle-test';
const realFetch = globalThis.fetch;

/** Entry 100, stop 98, target 106. The move comes half an hour after the call. */
const add = (id: string, coin: string, emittedAt: number): void => {
    const wrote = appendSignalEvent({
        v: 1, type: 'emit', at: emittedAt, id,
        signal: {
            id, coin, direction: 'long', entry: 100, stop: 98, target: 106, emittedAt, expiresAt: emittedAt + 4 * HOUR,
            evidenceRefs: [], dataHash: 'unavailable', provider: 'test', model: 'test', promptVersion: 'test', source: 'signal', thesis: 'Reclaim of the shelf.',
        },
    } as never, USER);
    assert.ok(wrote.ok, wrote.error);
};

/** Binance's tape: flat at 100, with one wide bar half an hour after each call. A coin not listed here has no prices. */
let moves: Record<string, { at: number; high: number; low: number; missing?: [from: number, to: number] }>;
const klines = (url: string): Response => {
    const q = new URL(url).searchParams;
    const move = moves[q.get('symbol') ?? ''];
    if (!url.includes('/klines') || !move || q.get('interval') !== '5m') return new Response('{"msg":"Invalid symbol."}', { status: 400 });
    const limit = Number(q.get('limit') ?? 500);
    const end = Number(q.get('endTime') ?? Date.now());
    const first = q.has('startTime') ? Math.ceil(Number(q.get('startTime')) / BAR) * BAR : Math.floor(end / BAR) * BAR - (limit - 1) * BAR;
    const rows: unknown[] = [];
    for (let t = first; t <= end && rows.length < limit; t += BAR) {
        if (move.missing && t >= move.missing[0] && t < move.missing[1]) continue;
        const hit = move.at >= t && move.at < t + BAR;
        rows.push([t, '100', String(hit ? move.high : 100.5), String(hit ? move.low : 99.5), '100', '10', t + BAR - 1, '1000', 5, '5', '500', '0']);
    }
    return new Response(JSON.stringify(rows), { status: 200 });
};
const statusOf = (id: string) => readSignals(USER).find(r => r.signal.id === id)?.status;

describe('grading open signals', () => {
    beforeEach(() => {
        moves = {};
        __clearSignalLedgerForTests(USER);
        globalThis.fetch = (async () => new Response('{"code":"51001","data":[]}', { status: 200 })) as typeof fetch; // OKX has none of these
        __futuresRateLimitTestHooks.setFetchImpl(async url => klines(String(url)));
    });
    afterEach(() => {
        globalThis.fetch = realFetch;
        __futuresRateLimitTestHooks.reset();
        __clearSignalLedgerForTests(USER);
    });

    it('grades a signal from days ago on the prices of its own window', async () => {
        const emittedAt = Date.now() - 72 * HOUR;
        add('old-win', 'AAAUSDT', emittedAt);
        moves.AAAUSDT = { at: emittedAt + HOUR / 2, high: 107, low: 99.5 };
        await settleDueSignals(USER, { force: true });
        const row = readSignals(USER)[0];
        assert.equal(row.status, 'won');
        assert.equal(row.resolution?.primarySource, 'binance');
        assert.ok(Math.abs(signalEndedAt(row) - moves.AAAUSDT.at) <= BAR, 'it ended three days ago, whenever it was graded');
    });

    it('four signals without prices do not stop a newer one from being graded', async () => {
        for (let i = 0; i < 4; i += 1) add(`stuck-${i}`, `GONE${i}USDT`, Date.now() - (72 - i) * HOUR);
        const emittedAt = Date.now() - 3 * HOUR;
        add('fresh', 'BBBUSDT', emittedAt);
        moves.BBBUSDT = { at: emittedAt + HOUR / 2, high: 107, low: 99.5 };
        await settleDueSignals(USER, { force: true });
        await settleDueSignals(USER, { force: true });
        assert.equal(statusOf('fresh'), 'won');
        assert.equal(statusOf('stuck-0'), 'open', 'no prices is never read as a result');
    });

    it('losses from days ago, graded today, do not pause new signals today', async () => {
        for (const [i, coin] of ['CCCUSDT', 'DDDUSDT', 'EEEUSDT'].entries()) {
            const emittedAt = Date.now() - (72 - i) * HOUR;
            add(`loss-${i}`, coin, emittedAt);
            moves[coin] = { at: emittedAt + HOUR / 2, high: 100.5, low: 97 };
        }
        await settleDueSignals(USER, { force: true });
        assert.deepEqual(readSignals(USER).map(r => r.status), ['lost', 'lost', 'lost']);
        const next = emitSignal({
            coin: 'ETHUSDT', direction: 'Long', entry: 100, stop: 98, target: 106, expiresInMinutes: 60, thesis: 'Reclaim of the shelf.', evidence: ['get_key_levels'],
        }, { defaultSymbol: 'ETHUSDT', user: USER });
        assert.ok(next.ok, next.ok ? '' : next.error);
    });

    it('a call made before a revision is not evidence for it, however late it is graded', async () => {
        const approvedAt = Date.now() - 48 * HOUR;
        for (const [id, coin, emittedAt] of [['before', 'FFFUSDT', approvedAt - 24 * HOUR], ['after', 'GGGUSDT', approvedAt + HOUR]] as const) {
            add(id, coin, emittedAt);
            moves[coin] = { at: emittedAt + HOUR / 2, high: 107, low: 99.5 };
        }
        await settleDueSignals(USER, { force: true });
        assert.deepEqual(readSignals(USER).map(r => r.status), ['won', 'won']);
        const key = `harness_optimization_v1_${USER}`;
        await setPreferenceObject(key, {
            lastPassAt: new Date(0).toISOString(),
            proposal: { id: 'p', status: 'approved', approvedAt: new Date(approvedAt).toISOString(), baseline: { hitRate: 0.5, samples: 10 } },
        });
        await runPromptRevisionPass(USER);
        const state = await getPreferenceObject<{ proposal: { holdout: { fills: number } } }>(key);
        assert.equal(state?.proposal.holdout.fills, 1);
    });

    it('prices that stop early or have a hole leave the signal open, never "never triggered"', async () => {
        const emittedAt = Date.now() - 6 * HOUR;
        const hidden = { at: emittedAt + 2 * HOUR, high: 107, low: 97 };
        add('stops', 'HHHUSDT', emittedAt);
        add('hole', 'IIIUSDT', emittedAt);
        moves.HHHUSDT = { ...hidden, missing: [emittedAt + HOUR, Infinity] };
        moves.IIIUSDT = { ...hidden, missing: [emittedAt + HOUR, emittedAt + 3 * HOUR] };
        await settleDueSignals(USER, { force: true });
        assert.deepEqual([statusOf('stops'), statusOf('hole')], ['open', 'open']);
    });

    it('two refused signals without prices do not block a third', async () => {
        for (const [i, coin] of ['GONE8USDT', 'GONE9USDT', 'JJJUSDT'].entries()) {
            const emittedAt = Date.now() - (72 - i) * HOUR;
            const refusal = { id: `refused-${i}`, coin, direction: 'long', entry: 100, stop: 98, target: 106, emittedAt, expiresAt: emittedAt + 4 * HOUR, rule: 'cooldown', reason: 'test' };
            assert.ok(appendSignalEvent({ v: 1, type: 'refuse', at: emittedAt, id: refusal.id, refusal } as never, USER).ok);
            if (i === 2) moves[coin] = { at: emittedAt + HOUR / 2, high: 107, low: 99.5 };
        }
        await settleRefusedSignals(USER);
        await settleRefusedSignals(USER);
        const graded = foldRefusals(readSignalEvents(USER)).filter(r => r.status !== 'open');
        assert.deepEqual(graded.map(r => r.refusal.id), ['refused-2']);
    });

    it('two losses from one session stay one session, and old ones stay old, whenever they are graded', () => {
        const DAY = 24 * HOUR;
        const now = Date.now();
        const loss = (id: string, endedAt: number, gradedAt: number) => ({
            signal: { id, coin: 'BTCUSDT', direction: 'long', emittedAt: endedAt - HOUR, expiresAt: endedAt + HOUR },
            resolution: { status: 'lost', at: gradedAt, exitAt: endedAt - BAR, outcomeR: -1.1, grossR: -1 },
        });
        const same = [loss('a', now - 5 * DAY, now - DAY), loss('b', now - 5 * DAY, now)];
        const keys = listFinishedTrades([], same as never, now).map(s => s.sessionKey);
        assert.equal(keys.length, 2);
        assert.equal(new Set(keys).size, 1);
        const old = [loss('c', now - 40 * DAY, now)];
        assert.equal(listFinishedTrades([], old as never, now).length, 0);
        assert.equal(baselineHitRate(old as never, now).samples, 0);
    });
});
