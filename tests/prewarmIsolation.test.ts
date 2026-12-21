/**
 * Two turns can run at once (RunCoordinator is per session). A speculative
 * pre-warm belongs to the turn that started it, and a cached payload belongs to
 * the chart it was read for. Both are exercised through the real tool loop and
 * the real executor, with only the model stream and `fetch` faked.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installStorageShim, installWindowShim } from './helpers/testEnvironment';

installStorageShim();
installWindowShim();

const { runDeskToolLoop, executeDeskTool } = await import('../src/services/analysis/DeskToolsService');
const { cacheTool, chartCacheScope, clearDeskToolCache, inFlightPrewarm, toolCacheKey } = await import('../src/services/analysis/deskTools/toolCache');
type DeskStreamTurn = import('../src/services/analysis/deskTools/types').DeskStreamTurn;

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
    clearDeskToolCache();
});

const config = {
    id: 'mock', name: 'Mock', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', apiFormat: 'chat_completions' as const,
    models: ['m'], selectedModel: 'm', isEnabled: true, isBuiltIn: false,
};
const call = { id: 'c1', name: 'web_search', arguments: { query: 'btc etf flows' } };
const tick = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const runTurn = (sessionId: string, streamTurn: DeskStreamTurn, signal?: AbortSignal) => runDeskToolLoop({
    config,
    messages: [{ role: 'user', content: 'news?' }],
    sendTurn: async () => { throw new Error('the streaming path is under test'); },
    streamTurn,
    options: { signal },
    sessionId,
    defaultSymbol: 'BTCUSDT',
    allowedTools: ['web_search'],
    memoryEnabled: false,
});

describe('speculative pre-warm isolation', () => {
    it('a turn never waits on the fetch another session started, and still joins its own', async () => {
        let searches = 0;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            // The JSON endpoint only: one `web_search` also asks an HTML one.
            if (!String(input).includes('format=json')) return new Response('', { status: 404 });
            searches += 1;
            // Session A's source hangs until A is stopped.
            if (searches === 1) {
                return new Promise<Response>((_, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError')), { once: true });
                });
            }
            await tick(30);
            return new Response(JSON.stringify({ AbstractText: 'Inflows rose.' }), { status: 200 });
        }) as typeof fetch;

        const stopA = new AbortController();
        const turnA = runTurn('session-a', async function* (_c, _m, options) {
            options?.onStreamToolCallReady?.(call);
            await new Promise<void>(resolve => { options?.signal?.addEventListener('abort', () => resolve(), { once: true }); });
            throw new DOMException('stopped', 'AbortError');
            yield '';
        }, stopA.signal).catch(() => 'stopped');
        await tick(5);
        assert.equal(inFlightPrewarm.size, 1);

        let round = 0;
        const turnB = runTurn('session-b', async function* (_c, _m, options) {
            round += 1;
            if (round === 1) {
                options?.onStreamToolCallReady?.(call);
                assert.equal(inFlightPrewarm.size, 2, 'B starts its own fetch');
                options?.onStreamToolCalls?.([call]);
                return;
            }
            yield 'Inflows rose.';
        });
        const first = await Promise.race([turnB.then(() => 'B answered'), tick(3_000).then(() => 'B stalled on A')]);
        const afterB = searches;
        stopA.abort();
        assert.equal(first, 'B answered');
        assert.equal(await turnA, 'stopped');
        assert.equal(afterB, 2, 'one search per turn: B joined its own pre-warm instead of repeating it');
        assert.equal(inFlightPrewarm.size, 0, 'settled pre-warms remove themselves');
    });
});

describe('tool cache scope', () => {
    it('a call that takes its interval from the chart is not served another interval\'s payload', async () => {
        globalThis.fetch = (async () => { throw new Error('offline'); }) as typeof fetch;
        const read = { id: 'd1', name: 'divergences', arguments: {} };
        cacheTool(toolCacheKey(read, chartCacheScope('BTCUSDT', '15m')), 'FIFTEEN-MINUTE READ');
        const context = { defaultSymbol: 'BTCUSDT', allowedTools: ['divergences'] };
        const same = await executeDeskTool(read, { ...context, chartInterval: '15m' });
        assert.match(same.content, /FIFTEEN-MINUTE READ/);
        const other = await executeDeskTool(read, { ...context, chartInterval: '4h' });
        assert.doesNotMatch(other.content, /FIFTEEN-MINUTE READ/);
    });
});
