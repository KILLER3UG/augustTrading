/**
 * Wave B regressions (offline: no network, no provider, no DNS).
 *
 * 1. Pin-aware session trimming: the dock's save path reads the canonical
 *    conversation pin store, maps it to session ids, and the trim keeps the
 *    pinned oldest sessions.
 * 2. The active-conversation pointer has ONE owner: the profile pointer wins;
 *    the legacy dock-session cache is read only when it cannot resolve.
 * 3. The DNS-rebinding SSRF guard: a public NAME must not resolve inward, while
 *    a literal local model server stays usable when the caller allows it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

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
const storage = globalThis.localStorage as Storage;
if (!g.window) {
    g.window = {
        setTimeout: (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => setTimeout(fn, ms, ...a),
        clearTimeout: (id: number) => clearTimeout(id),
        addEventListener: () => {},
        removeEventListener: () => {},
        localStorage: storage,
    };
}

const restoreActiveUser = (t: { after: (fn: () => void) => void }): void => {
    const previous = storage.getItem('last_active_user');
    t.after(() => {
        if (previous === null) storage.removeItem('last_active_user');
        else storage.setItem('last_active_user', previous);
    });
};

test('pin-aware trimming keeps the oldest PINNED sessions and drops the oldest unpinned', async (t) => {
    const user = 'waveB-pin-user';
    restoreActiveUser(t);
    storage.setItem('last_active_user', user);
    // Seed MORE than MAX_SESSIONS (12) directly in the store, oldest first:
    // the two oldest carry pinned conversations. This is the shape a long-lived
    // profile has, and the shape the live cap never produces.
    const seeded = Array.from({ length: 16 }, (_, i) => ({
        id: `s-${i}`,
        title: `thread ${i}`,
        titleSource: 'default',
        createdAt: i,
        updatedAt: i,
        kind: 'solo',
        conversationId: `conv-${i}`,
        entries: [],
    }));
    storage.setItem(`trade_chat_sessions_v1_${user}`, JSON.stringify(seeded));
    storage.setItem(`conversation_pins_v1:${user}`, JSON.stringify(['conv-0', 'conv-1']));

    const chatStore = await import('../src/services/trade/chatStore');
    // Any active-session change schedules the debounced persist, which is the
    // path that now passes the pin set into saveSessions.
    chatStore.setActiveId('s-10');
    await new Promise(resolve => setTimeout(resolve, 550));

    const persisted = JSON.parse(storage.getItem(`trade_chat_sessions_v1_${user}`) ?? '[]') as Array<{ id: string }>;
    const ids = persisted.map(s => s.id);
    assert.equal(persisted.length, 12, 'the count cap still holds');
    assert.ok(ids.includes('s-0') && ids.includes('s-1'), 'the two oldest PINNED sessions survive');
    assert.ok(!ids.includes('s-2'), 'the oldest unpinned session is the one trimmed');
});

test('active conversation pointer: profile wins, legacy cache is a one-time migration', async (t) => {
    const user = 'waveB-pointer-user';
    restoreActiveUser(t);
    storage.setItem('last_active_user', user);
    storage.setItem(`trade_chat_sessions_v1_${user}`, JSON.stringify([
        { id: 's-a', entries: [], conversationId: 'conv-a' },
        { id: 's-b', entries: [], conversationId: 'conv-b' },
    ]));
    const { readActiveSessionCache, resolveBootActiveConversation, writeActiveSessionCache } =
        await import('../src/services/trade/activeConversationPointer');
    writeActiveSessionCache('s-b', user);
    assert.equal(readActiveSessionCache(user), 's-b', 'the cache round-trips through one owner');

    // The durable pointer wins even when the legacy cache names another.
    assert.deepEqual(
        resolveBootActiveConversation('conv-a', ['conv-a', 'conv-b'], user),
        { conversationId: 'conv-a', adoptedLegacy: false },
    );
    // No pointer: adopt the legacy session's binding ONCE.
    assert.deepEqual(
        resolveBootActiveConversation(null, ['conv-a', 'conv-b'], user),
        { conversationId: 'conv-b', adoptedLegacy: true },
    );
    // A pointer that no longer exists migrates the same way.
    assert.deepEqual(
        resolveBootActiveConversation('conv-gone', ['conv-a', 'conv-b'], user),
        { conversationId: 'conv-b', adoptedLegacy: true },
    );
    // Nothing resolves: the caller falls back to its own first row.
    assert.deepEqual(
        resolveBootActiveConversation(null, ['conv-x'], user),
        { conversationId: null, adoptedLegacy: false },
    );
});

const require = createRequire(import.meta.url);
const policy = require('../shared/providerRequestPolicy.cjs') as {
    isPrivateOrReservedIp: (ip: string) => boolean;
    assertSafeResolvedUrl: (
        url: string,
        opts?: { allowLoopback?: boolean; lookup?: (hostname: string, options: object) => Promise<Array<{ address: string }>> },
    ) => Promise<{ addresses: string[] }>;
};

test('isPrivateOrReservedIp classifies IPv4, IPv6 and IPv4-mapped addresses', () => {
    for (const ip of [
        '127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1', '169.254.169.254',
        '0.0.0.0', '100.64.0.1', '::1', '::', 'fc00::1', 'fe80::1',
        '::ffff:127.0.0.1', '::ffff:7f00:1',
    ]) {
        assert.equal(policy.isPrivateOrReservedIp(ip), true, `${ip} must classify private/reserved`);
    }
    for (const ip of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) {
        assert.equal(policy.isPrivateOrReservedIp(ip), false, `${ip} must classify public`);
    }
});

test('assertSafeResolvedUrl rejects inward DNS answers and preserves local model servers', async () => {
    const lookup = async (hostname: string): Promise<Array<{ address: string }>> => {
        if (hostname === 'evil.example') return [{ address: '127.0.0.1' }];
        if (hostname === 'meta.example') return [{ address: '169.254.169.254' }];
        if (hostname === 'mixed.example') return [{ address: '1.1.1.1' }, { address: '10.0.0.1' }];
        if (hostname === 'empty.example') return [];
        return [{ address: '93.184.216.34' }];
    };
    // A NAME resolving inward is refused even when literal loopback is allowed:
    // the allowance is for the address the trader typed, not for a name.
    await assert.rejects(() => policy.assertSafeResolvedUrl('https://evil.example/v1', { lookup, allowLoopback: true }), /Blocked/);
    await assert.rejects(() => policy.assertSafeResolvedUrl('https://meta.example/v1', { lookup }), /Blocked/);
    await assert.rejects(() => policy.assertSafeResolvedUrl('https://mixed.example/v1', { lookup }), /Blocked/);
    await assert.rejects(() => policy.assertSafeResolvedUrl('https://empty.example/v1', { lookup }), /Blocked/);
    await policy.assertSafeResolvedUrl('https://good.example/v1', { lookup });

    // LM Studio / Ollama on literal loopback keeps working.
    await policy.assertSafeResolvedUrl('http://127.0.0.1:1234/v1', { lookup, allowLoopback: true });
    await policy.assertSafeResolvedUrl('http://localhost:11434/v1', { lookup, allowLoopback: true });
    // …and is still refused when the caller does not permit it.
    await assert.rejects(() => policy.assertSafeResolvedUrl('http://127.0.0.1:1234/v1', { lookup, allowLoopback: false }), /Blocked/);
    await assert.rejects(() => policy.assertSafeResolvedUrl('http://localhost:11434/v1', { lookup, allowLoopback: false }), /Blocked/);
});
