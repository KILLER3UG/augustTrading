/**
 * decisionEvidence.test.ts — the EVIDENCE half of the training-corpus
 * recorder, offline.
 *
 * Pins: exact tool-name matching (bare and `mcp__<server>__<tool>`, never a
 * substring), JSON-object parsing with error/unavailable results refused, the
 * size ceiling refusing rather than clipping, recursive secret redaction that
 * keeps nulls null, last-wins dedupe per (kind, symbol), and the end-to-end
 * export through `filterVerifiedTrajectories`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStorageShim } from './helpers/testEnvironment';

const { storage: localStorageShim, backing: memStorage } = createStorageShim();
const desktopStore = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = localStorageShim;
(globalThis as unknown as { window: Record<string, unknown> }).window = {
    localStorage: localStorageShim,
    setTimeout,
    clearTimeout,
    electronAPI: {
        isElectron: true,
        store: {
            read: async (k: string) => ({ ok: true, value: desktopStore.get(k) }),
            write: async (k: string, v: unknown) => {
                // Like the real store, which refuses anything but text.
                if (typeof v !== 'string') throw new TypeError('expected a string');
                desktopStore.set(k, v);
                return { ok: true };
            },
        },
    },
};

import {
    CSMF_TOOL_NAMES,
    evidenceFromPayload,
    MAX_EVIDENCE_PER_TURN,
    MAX_EVIDENCE_SNAPSHOT_CHARS,
    normalizeEvidence,
    type CapturedEvidence,
} from '../src/services/learning/trainingData/decisionEvidence';
import type { TrainingCaptureRecord } from '../src/services/learning/trainingData/captureRecord';
import { setCaptureEnabled, TRAINING_CAPTURE_KEY } from '../src/services/learning/trainingData/captureStore';
import { captureTurn } from '../src/services/learning/trainingData/captureTurn';
import { exportCorpusJsonl } from '../src/services/learning/trainingData/exportCapturedTurns';
import { redactSensitiveText, sanitizeToolTrajectory } from '../src/services/learning/trainingData/redactSecrets';
import { filterVerifiedTrajectories } from '../src/services/learning/trainingData/verifiedTrajectories';
import { TradeOutcome } from '../src/types/enums';
import type { LoggedTrade } from '../src/types/trade';

const amtSnapshot = {
    asset: 'SOLUSDT',
    asof_ms: 1764230400000,
    price: 168.42,
    levels: { val: 164.1, poc: 166.85, vah: 170.3 },
    zone: 'discount',
    action: 'WATCH',
    effort_result: 'absorption',
    delta_sign: 'positive',
    entry_gate_step1_anomaly: true,
    entry_gate_step2_confirm: false,
    btc_dominance_pct: null,
    btc_dominance_trend: null,
    total_mcap_trend: null,
    liquidation_imbalance: null,
    missing_feeds: ['btc_dominance_pct', 'btc_dominance_trend', 'total_mcap_trend', 'liquidation_imbalance'],
};

const csmfSignal = {
    symbol: 'SOLUSDT',
    engine: 'K2-CSMF-v2',
    signal: 'LONG_ENTRY',
    rankInTop30: 4,
    compositeScore: 0.71,
    expectedCarryAnnPct: 18.4,
    recommendedHedgeSymbol: 'BTCUSDT',
};

const record = (turns: TrainingCaptureRecord[] = []): TrainingCaptureRecord[] => turns;

test('AMT snapshot tool is accepted bare and MCP-prefixed, with the exact tool name', () => {
    const bare = evidenceFromPayload('amt_auction_snapshot', JSON.stringify(amtSnapshot));
    assert.ok(bare);
    assert.equal(bare.kind, 'amt');
    assert.equal(bare.tool, 'amt_auction_snapshot');
    assert.equal(bare.symbol, 'SOLUSDT');
    assert.deepEqual(bare.snapshot, amtSnapshot);

    const prefixed = evidenceFromPayload('mcp__august_offline__august_offline_amt_snapshot', JSON.stringify(amtSnapshot));
    assert.ok(prefixed);
    assert.equal(prefixed.kind, 'amt');
    assert.equal(prefixed.tool, 'mcp__august_offline__august_offline_amt_snapshot');
    assert.deepEqual(prefixed.snapshot, amtSnapshot);

    const otherBare = evidenceFromPayload('august_offline_amt_snapshot', JSON.stringify(amtSnapshot));
    assert.equal(otherBare?.kind, 'amt');
});

test('CSMF signal tool is accepted bare and MCP-prefixed', () => {
    assert.deepEqual([...CSMF_TOOL_NAMES], ['alpha_symbol_signal']);
    const bare = evidenceFromPayload('alpha_symbol_signal', JSON.stringify(csmfSignal));
    assert.ok(bare);
    assert.equal(bare.kind, 'csmf');
    assert.equal(bare.symbol, 'SOLUSDT');
    assert.deepEqual(bare.snapshot, csmfSignal);

    const prefixed = evidenceFromPayload('mcp__agentic_trading__alpha_symbol_signal', JSON.stringify(csmfSignal));
    assert.ok(prefixed);
    assert.equal(prefixed.kind, 'csmf');
    assert.equal(prefixed.symbol, 'SOLUSDT');
    assert.deepEqual(prefixed.snapshot, csmfSignal);
});

test('lookalike tool names are rejected (exact match, never a substring)', () => {
    const json = JSON.stringify(amtSnapshot);
    assert.equal(evidenceFromPayload('my_amt_auction_snapshot_v2', json), null);
    assert.equal(evidenceFromPayload('amt_auction_snapshot_v2', json), null);
    assert.equal(evidenceFromPayload('mcp__srv__amt_auction_snapshot_v2', json), null);
    assert.equal(evidenceFromPayload('mcp__amt_auction_snapshot__web_fetch', json), null);
    assert.equal(evidenceFromPayload('mcp__srv__my_alpha_symbol_signal', JSON.stringify(csmfSignal)), null);
    assert.equal(evidenceFromPayload('alpha_market_scan', JSON.stringify(csmfSignal)), null);
    assert.equal(evidenceFromPayload('', json), null);
    // The other tool's payload under the wrong name: a non-evidence tool is
    // never accepted.
    assert.equal(evidenceFromPayload('get_market_packet', json), null);
});

test('garbage, array, null and error/unavailable text gives null', () => {
    assert.equal(evidenceFromPayload('amt_auction_snapshot', 'not json at all'), null);
    assert.equal(evidenceFromPayload('amt_auction_snapshot', ''), null);
    assert.equal(evidenceFromPayload('amt_auction_snapshot', null as unknown as string), null);
    assert.equal(evidenceFromPayload('amt_auction_snapshot', '[]'), null, 'a JSON array is not a snapshot object');
    assert.equal(evidenceFromPayload('amt_auction_snapshot', '[1,2,3]'), null);
    assert.equal(evidenceFromPayload('amt_auction_snapshot', '"just a string"'), null);
    assert.equal(evidenceFromPayload('amt_auction_snapshot', 'null'), null);
    assert.equal(evidenceFromPayload('mcp__srv__amt_auction_snapshot', '{"error":"boom"}'), null);
    assert.equal(evidenceFromPayload('amt_auction_snapshot', JSON.stringify({ ok: false, symbol: 'SOLUSDT' })), null);
    assert.equal(evidenceFromPayload('amt_auction_snapshot', JSON.stringify({ available: false, unavailableReason: 'fetch_failed' })), null);
    assert.equal(evidenceFromPayload('amt_auction_snapshot', JSON.stringify({ status: 'error' })), null);
    assert.equal(evidenceFromPayload('alpha_symbol_signal', 'DATA_UNAVAILABLE: alpha_symbol_signal — MCP timeout. The source FAILED; treat this as UNKNOWN, not as absence of evidence.'), null);
});

test('an oversized snapshot is refused, never clipped', () => {
    const big = {
        ...amtSnapshot,
        notes: Array.from({ length: 400 }, (_, i) => `row-${i}: ${'x'.repeat(40)}`),
    };
    assert.ok(JSON.stringify(big).length > MAX_EVIDENCE_SNAPSHOT_CHARS);
    assert.equal(evidenceFromPayload('amt_auction_snapshot', JSON.stringify(big)), null);

    // Just under the ceiling still lands, whole.
    const small = { asset: 'BTCUSDT', blob: 'y'.repeat(200) };
    const parsed = evidenceFromPayload('amt_auction_snapshot', JSON.stringify(small));
    assert.ok(parsed);
    assert.equal(parsed.snapshot.blob, small.blob);
});

test('null fields stay null, never 0', () => {
    const ev = evidenceFromPayload('august_offline_amt_snapshot', JSON.stringify(amtSnapshot));
    assert.ok(ev);
    assert.equal(ev.snapshot.btc_dominance_pct, null);
    assert.equal(ev.snapshot.btc_dominance_trend, null);
    assert.equal(ev.snapshot.total_mcap_trend, null);
    assert.equal(ev.snapshot.liquidation_imbalance, null);
    assert.deepEqual(ev.snapshot.missing_feeds, amtSnapshot.missing_feeds);
});

test('newer token shapes, key-bearing URLs and header pairs are redacted, market text is not', () => {
    const jwt = `eyJ${'a'.repeat(20)}.${'b'.repeat(24)}.${'c'.repeat(20)}`;
    const ev = evidenceFromPayload('amt_auction_snapshot', JSON.stringify({
        ...amtSnapshot,
        a: `github_pat_${'x1'.repeat(15)}`,
        b: `sent ${jwt} ok`,
        c: 'https://api.example.com/v1?symbol=SOLUSDT&apikey=plantedvalue123&limit=5',
        d: [{ name: 'X-Api-Key', value: 'plantedvalue123' }, { name: 'session', value: 'london' }],
        e: 'token unlock at 84,200',
    }));
    assert.ok(ev);
    assert.equal(ev.snapshot.a, '[REDACTED]');
    assert.equal(ev.snapshot.b, 'sent [REDACTED] ok');
    assert.equal(ev.snapshot.c, 'https://api.example.com/v1?symbol=SOLUSDT&apikey=[REDACTED]&limit=5');
    assert.deepEqual(ev.snapshot.d, [{ name: 'X-Api-Key', value: '[REDACTED]' }, { name: 'session', value: 'london' }]);
    assert.equal(ev.snapshot.e, 'token unlock at 84,200');
});

test('a planted api_key value and an sk-... string are redacted recursively', () => {
    const planted = {
        ...amtSnapshot,
        api_key: 'super-secret-value',
        nested: { deeper: { token: 'another-secret', note: 'key is sk-plantedsecret1234567890 here' } },
        list: [{ secret: 'list-secret', plain: 'ok' }, 'ghp_0123456789abcdefghijklmnop'],
    };
    const ev = evidenceFromPayload('amt_auction_snapshot', JSON.stringify(planted));
    assert.ok(ev);
    assert.equal(ev.snapshot.api_key, '[REDACTED]');
    assert.deepEqual(ev.snapshot.nested, { deeper: { token: '[REDACTED]', note: 'key is [REDACTED] here' } });
    assert.deepEqual(ev.snapshot.list, [{ secret: '[REDACTED]', plain: 'ok' }, '[REDACTED]']);
    // The rest of the snapshot is untouched.
    assert.equal(ev.snapshot.price, amtSnapshot.price);
    assert.deepEqual(ev.snapshot.levels, amtSnapshot.levels);

    // The moved helper is still reachable from trainingCapture (re-export).
    assert.equal(redactSensitiveText('token Bearer abcdef1234567890 ok'), 'token [REDACTED] ok');
    assert.deepEqual(sanitizeToolTrajectory([{ name: 'present_trade', args: { apiKey: 'x' }, ok: true }]), [
        { name: 'present_trade', args: { apiKey: '[REDACTED]' }, ok: true },
    ]);
});

test('dedupe keeps the LAST snapshot for each (kind, symbol) and caps at 6', () => {
    const first = evidenceFromPayload('amt_auction_snapshot', JSON.stringify({ ...amtSnapshot, price: 100 }));
    const second = evidenceFromPayload('mcp__srv__amt_auction_snapshot', JSON.stringify({ ...amtSnapshot, price: 200 }));
    const btc = evidenceFromPayload('amt_auction_snapshot', JSON.stringify({ ...amtSnapshot, asset: 'BTCUSDT', price: 98500 }));
    const csmf = evidenceFromPayload('mcp__agentic_trading__alpha_symbol_signal', JSON.stringify(csmfSignal));
    assert.ok(first && second && btc && csmf);

    const deduped = normalizeEvidence([first, second, btc, csmf]);
    assert.equal(deduped.length, 3);
    const sol = deduped.find(e => e.kind === 'amt' && e.symbol === 'SOLUSDT');
    assert.equal(sol?.snapshot.price, 200, 'the LAST snapshot for (amt, SOLUSDT) wins');
    assert.equal(deduped.filter(e => e.kind === 'amt' && e.symbol === 'SOLUSDT').length, 1);
    assert.equal(deduped.find(e => e.kind === 'amt' && e.symbol === 'BTCUSDT')?.snapshot.price, 98500);
    assert.equal(deduped.find(e => e.kind === 'csmf')?.snapshot.signal, 'LONG_ENTRY');

    // Cap: 8 distinct symbols in, 6 kept, the most recent ones.
    const many: CapturedEvidence[] = Array.from({ length: 8 }, (_, i) => ({
        kind: 'amt' as const,
        tool: 'amt_auction_snapshot',
        symbol: `SYM${i}USDT`,
        snapshot: { asset: `SYM${i}USDT`, price: i },
    }));
    const capped = normalizeEvidence(many);
    assert.equal(capped.length, MAX_EVIDENCE_PER_TURN);
    assert.equal(MAX_EVIDENCE_PER_TURN, 6);
    assert.deepEqual(capped.map(e => e.symbol), ['SYM2USDT', 'SYM3USDT', 'SYM4USDT', 'SYM5USDT', 'SYM6USDT', 'SYM7USDT']);

    assert.deepEqual(normalizeEvidence([]), []);
    assert.deepEqual(normalizeEvidence(undefined), []);
});

test('end to end: a settled turn with AMT evidence exports context.evidence[0].snapshot equal to the input', async () => {
    desktopStore.clear();
    memStorage.clear();
    setCaptureEnabled(true);

    const ev = evidenceFromPayload('amt_auction_snapshot', JSON.stringify(amtSnapshot));
    assert.ok(ev);
    assert.equal(ev.snapshot.btc_dominance_pct, null, 'the null field survives the round trip');

    const capRes = await captureTurn({
        surface: 'dock',
        symbol: 'SOLUSDT',
        model: { provider: 'Mock', model: 'mock-1' },
        effort: 'high',
        userText: 'Where do I enter SOL?',
        finalText: 'Watching the SOLUSDT VAL retest.',
        reasoning: 'AMT snapshot says discount, step 2 not confirmed.',
        toolEvents: ['amt_auction_snapshot ✓', 'present_trade ✓'],
        toolTrajectory: [{ name: 'amt_auction_snapshot', args: { symbol: 'SOLUSDT' }, ok: true }],
        evidence: [ev],
        actions: [],
        planId: 'plan-amt-1',
        playbookId: 'amt_orderflow',
        snapshot: null,
    });
    assert.equal(capRes.ok, true);

    const stored = JSON.parse(desktopStore.get(TRAINING_CAPTURE_KEY) ?? 'null') as { records: TrainingCaptureRecord[] };
    assert.equal(stored.records.length, 1);
    assert.equal(stored.records[0].evidence?.length, 1);

    const journalTrades = [{
        id: 'j-1',
        planId: 'plan-amt-1',
        coin: 'SOLUSDT',
        direction: 'Long',
        outcome: TradeOutcome.WIN,
        netR: 2.0,
    } as unknown as LoggedTrade];

    const verified = filterVerifiedTrajectories(stored.records, { journalTrades, declines: [] });
    assert.equal(verified.length, 1);
    assert.deepEqual(verified[0].context.evidence[0].snapshot, amtSnapshot);
    assert.equal(verified[0].context.evidence[0].kind, 'amt');
    assert.equal(verified[0].context.evidence[0].symbol, 'SOLUSDT');

    // The corpus export carries the same evidence under input.evidence.
    const corpus = await exportCorpusJsonl([{ planId: 'plan-amt-1', json: { outcome: 'WIN' } }]);
    assert.equal(corpus.ok, true);
    if (corpus.ok) {
        const row = JSON.parse(corpus.jsonl.trim()) as { input: { evidence?: Array<{ snapshot: Record<string, unknown> }> } };
        assert.equal(row.input.evidence?.length, 1);
        assert.deepEqual(row.input.evidence[0].snapshot, amtSnapshot);
    }
});

test('end to end: a turn without evidence exports context.evidence as [] and stores no evidence field', async () => {
    desktopStore.clear();
    memStorage.clear();
    setCaptureEnabled(true);

    const capRes = await captureTurn({
        surface: 'dock',
        symbol: 'BTCUSDT',
        model: { provider: 'Mock', model: 'mock-1' },
        effort: 'high',
        userText: 'Long BTC?',
        finalText: 'Plan presented.',
        reasoning: 'Structure read.',
        toolEvents: ['present_trade ✓'],
        toolTrajectory: [{ name: 'present_trade', args: { symbol: 'BTCUSDT' }, ok: true }],
        actions: [],
        planId: 'plan-no-ev',
        playbookId: 'vwap_reclaim',
        snapshot: null,
    });
    assert.equal(capRes.ok, true);

    const stored = JSON.parse(desktopStore.get(TRAINING_CAPTURE_KEY) ?? 'null') as { records: TrainingCaptureRecord[] };
    assert.equal(stored.records.length, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(stored.records[0], 'evidence'), false, 'absent when empty');

    const journalTrades = [{
        id: 'j-2',
        planId: 'plan-no-ev',
        coin: 'BTCUSDT',
        direction: 'Long',
        outcome: TradeOutcome.WIN,
        netR: 1.5,
    } as unknown as LoggedTrade];

    const verified = filterVerifiedTrajectories(stored.records, { journalTrades, declines: [] });
    assert.equal(verified.length, 1);
    assert.deepEqual(verified[0].context.evidence, []);

    const corpus = await exportCorpusJsonl([]);
    assert.equal(corpus.ok, true);
    if (corpus.ok) {
        const row = JSON.parse(corpus.jsonl.trim()) as { input: Record<string, unknown> };
        assert.deepEqual(Object.keys(row.input).sort(), ['toolEvents', 'userText'], 'no evidence key when none');
    }
});

test('captureTurn normalizes evidence (dedupe last, cap 6) before storing', async () => {
    desktopStore.clear();
    memStorage.clear();
    setCaptureEnabled(true);

    const evidence: CapturedEvidence[] = [];
    for (let i = 0; i < 8; i += 1) {
        evidence.push({
            kind: 'amt',
            tool: 'amt_auction_snapshot',
            symbol: 'SOLUSDT',
            snapshot: { asset: 'SOLUSDT', price: i },
        });
        if (i === 2) {
            evidence.push({ kind: 'csmf', tool: 'alpha_symbol_signal', symbol: 'SOLUSDT', snapshot: { ...csmfSignal } });
        }
    }
    const res = await captureTurn({
        surface: 'chat',
        symbol: 'SOLUSDT',
        model: null,
        effort: null,
        userText: 'q',
        finalText: 'a',
        reasoning: '',
        toolEvents: [],
        evidence,
        actions: [],
        planId: null,
        snapshot: null,
    });
    assert.equal(res.ok, true);
    const stored = JSON.parse(desktopStore.get(TRAINING_CAPTURE_KEY) ?? 'null') as { records: TrainingCaptureRecord[] };
    const evs = stored.records[0].evidence ?? [];
    assert.equal(evs.length, 2);
    assert.equal(evs.find(e => e.kind === 'amt')?.snapshot.price, 7);
    assert.equal(evs.find(e => e.kind === 'csmf')?.snapshot.signal, 'LONG_ENTRY');
});

test('an older record with no evidence field still exports context.evidence as []', () => {
    const legacy: TrainingCaptureRecord = {
        v: 1,
        at: '2026-11-27T08:00:00Z',
        kind: 'turn',
        surface: 'dock',
        symbol: 'BTCUSDT',
        model: { provider: 'Mock', model: 'mock-1' },
        effort: 'high',
        userText: 'check',
        finalText: 'done',
        reasoning: '',
        toolEvents: ['get_market_packet ✓'],
        toolTrajectory: [{ name: 'get_market_packet', args: {}, ok: true }],
        actions: [],
        planId: 'plan-legacy',
        playbookId: null,
        snapshot: null,
        truncated: false,
    };
    const journalTrades = [{
        id: 'j-3',
        planId: 'plan-legacy',
        coin: 'BTCUSDT',
        direction: 'Long',
        outcome: TradeOutcome.WIN,
        netR: 1.1,
    } as unknown as LoggedTrade];
    const verified = filterVerifiedTrajectories(record([legacy]), { journalTrades, declines: [] });
    assert.equal(verified.length, 1);
    assert.deepEqual(verified[0].context.evidence, []);
});

test('a refused market read is never stored as evidence', () => {
    const refusal = { tool: 'amt_auction_snapshot', symbol: 'SOLUSDT', data_quality: { available: false, reason: 'venue down' }, values: null };
    assert.equal(evidenceFromPayload('amt_auction_snapshot', JSON.stringify(refusal)), null);
});

test('a damaged corpus file refuses new turns and is left as it was', async () => {
    desktopStore.clear();
    setCaptureEnabled(true);
    const turn = {
        surface: 'chat' as const, symbol: 'BTCUSDT', model: null, effort: null, userText: 'q', finalText: 'a',
        reasoning: '', toolEvents: [], actions: [], planId: null, snapshot: null,
    };
    for (const damaged of ['{"records":[', '{"other":1}', '"text"']) {
        desktopStore.set(TRAINING_CAPTURE_KEY, damaged);
        assert.deepEqual(await captureTurn(turn), { ok: false, reason: 'store-failed' });
        assert.equal(desktopStore.get(TRAINING_CAPTURE_KEY), damaged);
        assert.equal((await exportCorpusJsonl([])).ok, false);
    }
    desktopStore.clear();
    assert.deepEqual(await captureTurn(turn), { ok: true, recordCount: 1 });
});
