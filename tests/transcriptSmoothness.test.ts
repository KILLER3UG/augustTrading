/**
 * transcriptSmoothness — the pure pieces behind three owner reports
 * (2026-12-14):
 *   1. Thinking rows printed encrypted reasoning (`rt1.0.…`) as text:
 *      `readableReasoning` / `isOpaqueReasoningToken` drop ciphertext and keep
 *      every readable word, URL, price, ticker and id.
 *   2. A streamed answer sometimes "started over": an EDIT mid-stream (a
 *      marker peeled) re-faded the whole text. `appendStreamChunk` now keeps
 *      the shared prefix settled and fades only what changed.
 *   3. A provider needed a Display name: `resolveProviderDisplayName` falls
 *      back to the Provider ID.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isOpaqueReasoningToken, readableReasoning, splitReasoningAroundTools } from '../src/utils/traceText';
import { appendStreamChunk, commonPrefixLength } from '../src/utils/markdownBlocksCore';
import { resolveProviderDisplayName } from '../src/utils/providerUtils';

const BLOB = 'rt1.0.r4+oFSKFd0ioDqE5yfZLcmQcWb8SaSSaCHZ08klxAUeHGslb6LOhb3JzEjTpGnF9d5LBDSik8RrU';

describe('encrypted reasoning never renders as a trace', () => {
    it('an all-ciphertext trace is empty', () => {
        assert.equal(readableReasoning(BLOB), '');
        assert.equal(readableReasoning(`${BLOB}\n\n${BLOB.replace('rt1.0.', 'rt1.0.x')}`), '');
    });

    it('prose, tool mirrors and real identifiers survive', () => {
        const text = `Checking ETH near 1486.39 via https://api.example.com/v1/klines?symbol=ETHUSDT\n${BLOB}\n[Desk tools] key_levels ETHUSDT\nThen scan_setups_for_ETHUSDT_perpetual.`;
        const out = readableReasoning(text);
        assert.ok(!out.includes('rt1.0'));
        assert.match(out, /1486\.39/);
        assert.match(out, /https:\/\/api\.example\.com/);
        assert.match(out, /scan_setups_for_ETHUSDT_perpetual/);
        assert.equal(splitReasoningAroundTools(out).length, 2, 'the tool cut point is kept');
    });

    it('classifies tokens conservatively', () => {
        for (const t of ['BTCUSDT', 'v1.2.3', 'a3f9c2e1b7d04f6a9e8c1b2d3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a', '0xA3f9C2e1B7d04F6a9E8c1B2d3F4a5B6c7D8e9F0a']) {
            assert.equal(isOpaqueReasoningToken(t), false, t);
        }
        assert.equal(isOpaqueReasoningToken(BLOB), true);
        assert.equal(isOpaqueReasoningToken('rt1.0.Khmr9JI6yb50hJ'), true, 'a versioned prefix is enough mid-stream');
    });

    it('leaves text with no long runs untouched (same string, no work)', () => {
        const plain = 'Short words only, nothing opaque here.';
        assert.equal(readableReasoning(plain), plain);
    });
});

describe('an edit mid-stream does not restart the fade', () => {
    it('keeps the shared prefix settled and fades only the change', () => {
        let chunks = appendStreamChunk([], 'The level holds at **1486', 100, 60, 8);
        chunks = appendStreamChunk(chunks, 'The level holds at 1486.39 for now', 200, 60, 8);
        assert.equal(chunks[0].id, 0, 'the shared prefix is settled, not re-faded');
        assert.equal(chunks[0].text, 'The level holds at ');
        assert.equal(chunks.map(c => c.text).join(''), 'The level holds at 1486.39 for now');
        assert.ok(chunks.length === 2 && chunks[1].id > 0);
    });

    it('a shrink to a prefix keeps it all settled', () => {
        let chunks = appendStreamChunk([], 'Wait — ETH is **', 100, 60, 8);
        chunks = appendStreamChunk(chunks, 'Wait — ETH is ', 200, 60, 8);
        assert.deepEqual(chunks.map(c => [c.id, c.text]), [[0, 'Wait — ETH is ']]);
    });

    it('measures the shared prefix', () => {
        assert.equal(commonPrefixLength('abcdef', 'abcxyz'), 3);
        assert.equal(commonPrefixLength('', 'abc'), 0);
        assert.equal(commonPrefixLength('same', 'same'), 4);
    });
});

describe('a provider is named by its id when no display name is given', () => {
    it('falls back to the Provider ID, trims, and prefers a typed name', () => {
        assert.equal(resolveProviderDisplayName('', 'my-gateway'), 'my-gateway');
        assert.equal(resolveProviderDisplayName('   ', ' my-gateway '), 'my-gateway');
        assert.equal(resolveProviderDisplayName('Local Gateway', 'my-gateway'), 'Local Gateway');
        assert.equal(resolveProviderDisplayName('', ''), '');
    });
});
