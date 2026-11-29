/**
 * wave2PersistenceAndUiFixes - offline regressions for backup key coverage,
 * desktop session restore reconciliation, the palette gate leak, and the
 * null-dominance cache nit. No network, no provider keys.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const backing = new Map<string, string>([['last_active_user', 'wave2-user']]);
const fileStore = new Map<string, string>();
const storageShim: Storage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? (backing.get(k) as string) : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
};
const g = globalThis as unknown as Record<string, unknown>;
if (!g.localStorage) g.localStorage = storageShim;
if (!g.sessionStorage) g.sessionStorage = storageShim;
if (!g.window) {
    g.window = {
        localStorage: storageShim,
        electronAPI: {
            store: {
                read: async (k: string) => ({ ok: true, value: fileStore.get(k) ?? null }),
                write: async (k: string, v: string) => { fileStore.set(k, v); return { ok: true }; },
            },
        },
        setTimeout, clearTimeout, setInterval, clearInterval,
        requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16),
        cancelAnimationFrame: (id: number) => clearTimeout(id),
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true,
    };
}
if (!g.document) {
    g.document = {
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true, hidden: false,
        createElement: () => ({ click: () => {}, set href(_v: string) {}, set download(_v: string) {} }),
        body: { appendChild: () => {}, removeChild: () => {} },
    };
}

import {
    RAW_LOCAL_STORAGE_PREFIXES, mergeChatSessionsWithLive,
} from '../src/services/infrastructure/ExportService';
import { fileKeyFor } from '../src/services/infrastructure/storeBackend';
import { getWinRateColor } from '../src/components/dashboards/learning/shared';
import {
    fetchBTCDominance, __resetBtcDominanceCacheForTests,
} from '../src/services/analysis/CorrelationRiskService';

describe('C - backup prefix coverage', () => {
    it('every previously omitted live preference prefix is exported', () => {
        for (const p of [
            'august_chart_favorites_v1', 'august_chart_favbar_pos_v1',
            'august_trade_mode_v1', 'chart_indicators_v1',
            'conversation_pins_v1', 'guard_day_latch_v1',
            'training_capture_v1_enabled',
        ]) assert.ok(RAW_LOCAL_STORAGE_PREFIXES.includes(p), p);
    });
});

describe('C - desktop restore reconciliation', () => {
    it('preserves newer desktop file sessions instead of clobbering them', async () => {
        const key = 'trade_chat_sessions_v1_wave2-user';
        const newer = [{ id: 'desktop-newer', entries: [] }];
        const older = [{ id: 'legacy-older', entries: [] }];
        fileStore.set(fileKeyFor(key), JSON.stringify(newer));
        storageShim.setItem(key, JSON.stringify(older));
        // test:fast runs every file in one process: another file may own the
        // shared window shim, so install the desktop bridge for THIS assertion.
        const win = g.window as Record<string, unknown>;
        const previous = win.electronAPI;
        win.electronAPI = {
            store: {
                read: async (k: string) => ({ ok: true, value: fileStore.get(k) ?? null }),
                write: async (k: string, v: string) => { fileStore.set(k, v); return { ok: true }; },
            },
        };
        try {
            const merged = await mergeChatSessionsWithLive(key, [{ id: 'backup-row', entries: [] }]) as Array<{ id: string }>;
            const ids = merged.map(x => x.id);
            assert.ok(ids.includes('desktop-newer'));
            assert.ok(ids.includes('backup-row'));
            assert.ok(!ids.includes('legacy-older'));
        } finally {
            win.electronAPI = previous;
        }
    });
});

describe('D - chrome hues', () => {
    it('getWinRateColor uses no forbidden Tailwind hue utility', () => {
        const forbidden = /(amber|cyan|pink|fuchsia|violet|purple|sky|teal|yellow|orange)-\d{2,3}/;
        for (const rate of [0, 45, 55, 64, 65, 90, 100]) {
            const cls = getWinRateColor(rate);
            assert.ok(!forbidden.test(cls), cls);
        }
        assert.equal(getWinRateColor(55), 'text-zinc-300');
    });
});

describe('A1 - dominance cache', () => {
    it('does not cache null from an incomplete 200 payload', async () => {
        __resetBtcDominanceCacheForTests();
        const original = globalThis.fetch;
        try {
            globalThis.fetch = (async () => new Response(JSON.stringify({ data: {} }), { status: 200 })) as never;
            assert.equal(await fetchBTCDominance(), null);
            globalThis.fetch = (async () => new Response(JSON.stringify({
                data: { market_cap_percentage: { btc: 42 } },
            }), { status: 200 })) as never;
            assert.equal(await fetchBTCDominance(), 42);
        } finally {
            globalThis.fetch = original;
            __resetBtcDominanceCacheForTests();
        }
    });
});
