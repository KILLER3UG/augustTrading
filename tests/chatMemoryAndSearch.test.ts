/**
 * chatMemoryAndSearch — the four gaps taken from Claude's chat search + memory
 * design (2026-12-10):
 *   1. per-chat memory off, fixed at the first message (`ChatSession.memoryOff`);
 *   2. `session_search` hits carry a citation back to the original turn;
 *   3. the Dream moves what it removes to `profile/memory-history.md`;
 *   4. synonym-aware search, scored below the trader's own words.
 */
import { describe, it, beforeEach } from 'node:test';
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
if (!g.window) {
    g.window = {
        setTimeout: (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => setTimeout(fn, ms, ...a),
        clearTimeout: (id: number) => clearTimeout(id),
        setInterval: (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => setInterval(fn, ms, ...a),
        clearInterval: (id: number) => clearInterval(id),
        requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 16),
        cancelAnimationFrame: (id: number) => clearTimeout(id),
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true,
        localStorage: g.localStorage,
    };
}
if (!g.document) {
    g.document = { hidden: false, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true };
}

const chatStore = await import('../src/services/trade/chatStore');
const { turnCitationHref, parseTurnCitationHref } = await import('../src/utils/turnCitation');
const { expandSearchTerms, scoreWeightedTerms, SYNONYM_WEIGHT } = await import('../src/utils/searchSynonyms');
const { mergeMemoryHistory, formatDreamHistorySection } = await import('../src/services/learning/memoryHistory');
const { consolidateMemoryCore } = await import('../src/services/learning/memoryDream');
const fu = await import('../src/services/learning/featureUsage');

describe('gap 1 — per-chat memory off', () => {
    beforeEach(() => { chatStore.__resetForTests(); });

    it('is set before the first message and fixed after it', () => {
        chatStore.addSession({ kind: 'solo' });
        assert.equal(chatStore.isSessionMemoryOff(), false, 'default: memory follows Settings');
        assert.equal(chatStore.setActiveMemoryOff(true), true);
        assert.equal(chatStore.isSessionMemoryOff(), true);
        assert.equal(chatStore.setActiveMemoryOff(false), true, 'still blank — the choice can be undone');
        assert.equal(chatStore.setActiveMemoryOff(true), true);

        chatStore.mutate(chatStore.getActiveId(), s => ({ ...s, entries: [{ id: 'u1', role: 'user', text: 'hypothetical: BTC loses 60k', tools: [] }] }));
        assert.equal(chatStore.isMemoryChoiceLocked(), true);
        assert.equal(chatStore.setActiveMemoryOff(false), false, 'refused once the chat has a transcript');
        assert.equal(chatStore.isSessionMemoryOff(), true);
    });

    it('counts rows the store cannot see (an Agents-surface conversation) as a transcript', () => {
        chatStore.addSession({ kind: 'solo' });
        assert.equal(chatStore.setActiveMemoryOff(true, true), false);
        assert.equal(chatStore.isSessionMemoryOff(), false);
    });

    it('is never inherited by a new chat, and resolves by conversation id', () => {
        const sid = chatStore.bindConversation('conv-off');
        assert.equal(chatStore.getActiveId(), sid);
        chatStore.setActiveMemoryOff(true);
        assert.equal(chatStore.isConversationMemoryOff('conv-off'), true);
        chatStore.addSession({ kind: 'solo' });
        assert.equal(chatStore.isSessionMemoryOff(), false, 'a new chat starts with memory on');
        assert.equal(chatStore.isConversationMemoryOff('conv-other'), false);
    });
});

describe('gap 2 — turn citations', () => {
    it('round-trips ids with reserved characters', () => {
        const href = turnCitationHref('desk', 's-1:a/b', 'e#7');
        assert.ok(href.startsWith('#turn=desk:'));
        assert.deepEqual(parseTurnCitationHref(href), { surface: 'desk', sessionId: 's-1:a/b', turnId: 'e#7' });
        assert.deepEqual(parseTurnCitationHref(turnCitationHref('chat', 'conv-1')), { surface: 'chat', sessionId: 'conv-1' });
    });

    it('refuses anything that is not exactly the shape', () => {
        for (const bad of [undefined, '', 'https://x.test', '#turn=', '#turn=web:abc', '#turn=chat:', '#turn=chat:a:b:c', '#turn=chat:%E0%A4%A']) {
            assert.equal(parseTurnCitationHref(bad), null, String(bad));
        }
    });

    it('puts a cite link with the turn id in the seat digest', async () => {
        const { formatUnifiedSessionSearchDigest } = await import('../src/services/trade/sessionSearchTool');
        const digest = formatUnifiedSessionSearchDigest({
            hits: [{ sessionId: 'conv-9', title: 'ETH [squeeze]', at: '2026-12-01T10:00:00.000Z', role: 'ai', excerpt: 'the squeeze', score: 3, before: [], after: [], surface: 'chat', turnId: 'm-42' }],
            scannedSessions: 1, scannedEntries: 1, matchedBySurface: { chat: 1, desk: 0 },
        }, 3000);
        const link = /cite: \[([^\]]+)\]\(([^)]+)\)/.exec(digest);
        assert.ok(link, digest);
        assert.equal(link![1], 'ETH squeeze · 2026-12-01', 'brackets in a title cannot break the link');
        assert.deepEqual(parseTurnCitationHref(link![2]), { surface: 'chat', sessionId: 'conv-9', turnId: 'm-42' });
    });
});

describe('gap 3 — memory history', () => {
    it('keeps the whole removed entry, not an excerpt', () => {
        const long = `Risk note: ${'x'.repeat(400)}`;
        const memoryMd = Array.from({ length: 12 }, (_, i) => `## [2026-0${1 + (i % 9)}-1${i % 10}]\n${long} #${i}`).join('\n\n');
        const core = consolidateMemoryCore({ userMd: '', memoryMd, nowMs: Date.UTC(2026, 11, 10), ledger: [] });
        assert.ok(core.capDropped.length > 0, 'the fixture overflows the cap');
        assert.ok(core.capDropped.every(d => d.body.length > 400), 'body is the full entry');
        const section = formatDreamHistorySection(core, Date.UTC(2026, 11, 10));
        assert.match(section, /^## 2026-12-10T/);
        assert.match(section, /removed to fit the size limit/);
        assert.ok(section.includes('x'.repeat(400)));
    });

    it('writes nothing for a run that removed nothing', () => {
        assert.equal(formatDreamHistorySection({ entriesRemoved: [], capDropped: [] }, 0), '');
    });

    it('puts the newest run first and rolls whole old runs off, saying how many', () => {
        const run = (iso: string, n: number) => `## ${iso}\n- **Oldest entry** · MEMORY.md\n  > ${'y'.repeat(n)}`;
        let file = mergeMemoryHistory('', run('2026-12-01T00:00:00.000Z', 300), 1000);
        file = mergeMemoryHistory(file, run('2026-12-02T00:00:00.000Z', 300), 1000);
        assert.ok(file.indexOf('2026-12-02') < file.indexOf('2026-12-01'), 'newest first');
        file = mergeMemoryHistory(file, run('2026-12-03T00:00:00.000Z', 300), 1000);
        assert.ok(file.length <= 1000, `bounded (${file.length})`);
        assert.ok(!file.includes('2026-12-01'), 'the oldest run rolled off');
        assert.match(file, /> 1 older run\(s\) rolled off/);
        file = mergeMemoryHistory(file, run('2026-12-04T00:00:00.000Z', 300), 1000);
        assert.match(file, /> 2 older run\(s\) rolled off/, 'the count accumulates across writes');
    });

    it('never rolls off the run being written, however large', () => {
        const huge = `## 2026-12-05T00:00:00.000Z\n  > ${'z'.repeat(5000)}`;
        assert.ok(mergeMemoryHistory('', huge, 1000).includes('z'.repeat(5000)));
    });
});

describe('gap 4 — synonym search', () => {
    const GROUPS = [['eth', 'ether', 'ethereum'], ['squeeze', 'liquidation', 'liquidations']];

    it('expands typed terms once each, typed words first', () => {
        const out = expandSearchTerms(['ether', 'squeeze', 'ether'], GROUPS);
        assert.deepEqual(out.filter(t => !t.synonym).map(t => t.term), ['ether', 'squeeze']);
        assert.deepEqual(out.filter(t => t.synonym).map(t => t.term).sort(), ['eth', 'ethereum', 'liquidation', 'liquidations']);
        assert.ok(out.filter(t => t.synonym).every(t => t.weight === SYNONYM_WEIGHT));
    });

    it('a word the trader typed stays exact even when it is also a synonym', () => {
        const out = expandSearchTerms(['eth', 'ether'], GROUPS);
        assert.deepEqual(out.filter(t => !t.synonym).map(t => t.term), ['eth', 'ether']);
    });

    it('a synonym-only match scores below an exact match and says so', () => {
        const terms = expandSearchTerms(['ether'], GROUPS);
        const exact = scoreWeightedTerms('we sold ether into the squeeze', terms);
        const viaSyn = scoreWeightedTerms('we sold eth into the squeeze', terms);
        assert.ok(exact.score > viaSyn.score);
        assert.ok(viaSyn.score > 0, 'the synonym finds the turn');
        assert.equal(viaSyn.exactScore, 0, 'and is flagged as synonym-only');
        assert.equal(viaSyn.matched, 'eth');
    });

    it('expansion is by whole query token', () => {
        assert.equal(expandSearchTerms(['ethics'], GROUPS).length, 1);
    });

    it('the usage line judges the lexicon by declared thresholds', () => {
        const row = (q: number, hit: number) => fu.usageReport({ 'search.query': q, 'search.synonym_hit': hit } as Record<import('../src/services/learning/featureUsage').UsageEvent, number>)
            .find(r => r.feature === 'synonym search')!;
        assert.equal(row(0, 0).verdict, 'UNUSED');
        assert.equal(row(10, 5).verdict, 'NOT ENOUGH USE');
        assert.equal(row(40, 4).verdict, 'KEEP');
        assert.equal(row(40, 2).verdict, 'ENHANCE');
        assert.equal(row(100, 1).verdict, 'CUT');
    });
});
