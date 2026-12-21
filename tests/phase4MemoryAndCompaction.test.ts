import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    BackgroundCompactionStore,
    PRECOMPUTE_MAX_FAILURES,
    shouldStartPrecompute,
} from '../src/services/providers/backgroundCompaction';
import {
    buildTradingCompactionPrompt,
    formatDeterministicTradingHandoff,
} from '../src/services/providers/compactionTemplateCore';
import {
    attributeContextBuckets,
    formatCompactTokens,
} from '../src/utils/contextBucketsCore';

const ROWS = [
    { role: 'user', content: 'BTC long above 94.2k?' },
    { role: 'assistant', content: 'Holds while 93.8k holds.' },
];

describe('Phase 4 — backgroundCompaction', () => {
    it('triggers precompute only near ceiling while prompt cache is warm, and swaps ready summaries', async () => {
        const now = 1_000_000;
        assert.equal(shouldStartPrecompute({
            currentTokens: 150_000, ceilingTokens: 200_000, lastResponseAtMs: now - 60_000, nowMs: now,
        }), true);
        // Too cold (cache expired)
        assert.equal(shouldStartPrecompute({
            currentTokens: 150_000, ceilingTokens: 200_000, lastResponseAtMs: now - 290_000, nowMs: now,
        }), false);
        // Too far from ceiling
        assert.equal(shouldStartPrecompute({
            currentTokens: 50_000, ceilingTokens: 200_000, lastResponseAtMs: now - 10_000, nowMs: now,
        }), false);

        const store = new BackgroundCompactionStore();
        store.schedule({
            sessionId: 's1',
            keepId: 'm10',
            ceilingTokens: 100_000,
            currentTokens: 60_000,
            covered: ROWS,
            summarize: async () => '## Active Thesis\n- BTCUSDT long above 94.2k',
        });
        await new Promise(r => setTimeout(r, 10));
        const ready = store.takeReady('s1', 72_000, ROWS);
        assert.ok(ready?.summaryText.includes('BTCUSDT'));
        assert.equal(store.takeReady('s1', 72_000, ROWS), null);
    });

    it('drops a held summary when a covered row was edited or removed, keeps it when the thread only grew', async () => {
        const hold = async (): Promise<BackgroundCompactionStore> => {
            const store = new BackgroundCompactionStore();
            store.schedule({
                sessionId: 's1', keepId: 'len-2', ceilingTokens: 100_000, currentTokens: 60_000, covered: ROWS,
                summarize: async () => 'digest',
            });
            await new Promise(r => setTimeout(r, 0));
            return store;
        };
        const edited = [ROWS[0], { role: 'assistant', content: 'Holds while 93.5k holds.' }];
        assert.equal((await hold()).takeReady('s1', 61_000, edited), null, 'an edited row');
        assert.equal((await hold()).takeReady('s1', 61_000, [ROWS[0]]), null, 'a removed row');
        const grown = [...ROWS, { role: 'user', content: 'And ETH?' }];
        assert.equal((await hold()).takeReady('s1', 61_000, grown)?.summaryText, 'digest', 'new rows after the covered ones');
    });

    it('stops scheduling for good once a session reaches the failure cap', async () => {
        const store = new BackgroundCompactionStore();
        let calls = 0;
        const attempt = (n: number): boolean => store.schedule({
            sessionId: 's1', keepId: `len-${n}`, ceilingTokens: 100_000, currentTokens: 60_000 + n, covered: ROWS,
            summarize: async () => { calls += 1; return ''; },
        });
        for (let n = 0; n < 5; n += 1) {
            attempt(n);
            await new Promise(r => setTimeout(r, 0));
        }
        assert.equal(calls, PRECOMPUTE_MAX_FAILURES);
        assert.equal(store.getFailures('s1'), PRECOMPUTE_MAX_FAILURES);
    });

    it('does not pay for a second summary while one is running or still usable', async () => {
        const store = new BackgroundCompactionStore();
        let calls = 0;
        const attempt = (keepId: string, currentTokens: number): boolean => store.schedule({
            sessionId: 's1', keepId, ceilingTokens: 100_000, currentTokens, covered: ROWS,
            summarize: async () => { calls += 1; return 'digest'; },
        });
        assert.equal(attempt('len-10', 50_000), true);
        assert.equal(attempt('len-12', 52_000), false, 'one is in flight');
        await new Promise(r => setTimeout(r, 0));
        assert.equal(attempt('len-14', 80_000), false, 'the held one still covers it');
        assert.equal(attempt('len-40', 91_000), true, 'outgrown by more than the 40% tail');
        assert.equal(calls, 2);
    });
});

describe('Phase 4 — compactionTemplateCore', () => {
    it('builds structured trading handoff prompt and deterministic fallback', () => {
        const prompt = buildTradingCompactionPrompt('BTC 4h levels');
        assert.ok(prompt.includes('## Active Thesis'));
        assert.ok(prompt.includes('## Key Levels & Invalidation'));
        assert.ok(prompt.includes('BTC 4h levels'));

        const fallback = formatDeterministicTradingHandoff({
            symbol: 'BTCUSDT',
            interval: '4h',
            thesis: 'Long sweep reversal',
            levels: ['Entry 94,500 · Invalidation 93,850'],
            openQuestions: ['Check ETH funding?'],
        });
        assert.ok(fallback.includes('BTCUSDT 4h: Long sweep reversal'));
        assert.ok(fallback.includes('Check ETH funding?'));
    });
});

describe('Phase 4 — contextBucketsCore', () => {
    it('attributes messages into semantic buckets and formats compact token strings', () => {
        const res = attributeContextBuckets([
            { role: 'system', content: 'HARNESS CONTRACT ' + 'a'.repeat(400) },
            { role: 'tool', content: 'market_packet: ' + 'x'.repeat(700) },
            { role: 'user', content: 'What is the BTC invalidation?' },
        ], 100_000);
        assert.ok(res.buckets.some(b => b.id === 'system'));
        assert.ok(res.buckets.some(b => b.id === 'market_packets'));
        assert.ok(res.buckets.some(b => b.id === 'history'));
        assert.equal(formatCompactTokens(48_200), '48k');
        assert.equal(formatCompactTokens(4_860), '4.9k');
    });
});
