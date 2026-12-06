/**
 * O-96: the chat store is bounded in BYTES at write time, not only in counts.
 * Screenshots big enough to blow the browser budget are trimmed oldest-first;
 * every word of the transcript survives, and the newest screenshot stays.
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
if (!g.window) {
    g.window = {
        setTimeout, clearTimeout, setInterval, clearInterval,
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true,
    };
}

const cs = await import('../src/services/trade/chatSessions');

test('a store of screenshots over the budget saves under it, words intact, newest image kept', async () => {
    const image = `data:image/png;base64,${'A'.repeat(1_000_000)}`;
    const sessions = Array.from({ length: 4 }, (_, s) => ({
        id: `bb-${s}`, title: `chat ${s}`, createdAt: s, updatedAt: s, mode: 'solo',
        entries: Array.from({ length: 2 }, (_, i) => ({
            id: `bb-${s}-${i}`, role: i === 0 ? 'user' : 'ai', text: `words ${s}.${i}`, tools: [], image, at: s * 10 + i,
        })),
    })) as unknown as import('../src/services/trade/chatSessions').ChatSession[];
    assert.ok(JSON.stringify(sessions).length > cs.storedCharsBudget(), 'the fixture is over the budget');

    cs.saveSessions(sessions, []);
    await new Promise(r => setTimeout(r, 20));
    const raw = localStorage.getItem(cs.storageKey());
    assert.ok(raw, 'the transcript was written');
    assert.ok(raw!.length <= cs.storedCharsBudget(), `${raw!.length} chars is over the ${cs.storedCharsBudget()} budget`);
    const saved = JSON.parse(raw!) as Array<{ id: string; entries: Array<{ text: string; image?: string }> }>;
    const words = saved.flatMap(s => s.entries.map(e => e.text));
    for (let s = 0; s < 4; s += 1) for (let i = 0; i < 2; i += 1) {
        assert.ok(words.includes(`words ${s}.${i}`), `lost the words of ${s}.${i}`);
    }
    const newest = saved.find(s => s.id === 'bb-3')!;
    assert.ok(newest.entries.some(e => e.image), 'the newest screenshot is kept');
    assert.ok(!saved.find(s => s.id === 'bb-0')!.entries.some(e => e.image), 'the oldest screenshots go first');
});
