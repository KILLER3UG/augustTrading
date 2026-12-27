/**
 * dockRewindCommit — "Rewind to here" in the Chart AI dock really drops the
 * rewound turns when the replacement prompt is sent.
 *
 * The defect (2026-12-21): the composer committed the staged rewind before it
 * called send, so the turn runner's own commit found nothing and never trimmed.
 * Removing the composer's call was not enough on its own: the runner trimmed
 * AFTER painting the new question and answer (`slice(0, cut)` deleted them) and
 * after building the model's history (the rewound turns were still sent). A
 * session bound to a conversation also merged the canonical rows back in.
 *
 * These drive the real `send` against a local provider endpoint, so "what the
 * model sees" is the request body that actually left, not a reconstruction.
 */
import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';
import type { ProviderConfig } from '../src/types/provider';

const { storage } = installStorageShim();
installWindowShim({ localStorage: storage, animationFrame: true, forwardTimerArgs: true });
installDocumentShim({ visibilityState: true });

// Market data is offline here: every packet fetch fails fast and the context
// block degrades, which is the path the runner already tolerates. A test can
// hook the first fetch to stop the turn mid-fetch.
let onMarketFetch: (() => void) | null = null;
(globalThis as { fetch: typeof fetch }).fetch = async () => {
    const hook = onMarketFetch;
    onMarketFetch = null;
    hook?.();
    return new Response('{}', { status: 500 });
};
// The degraded packet logs one line per endpoint; keep the run readable.
const quiet = { warn: console.warn, error: console.error, log: console.log };
console.warn = () => {};
console.error = () => {};
console.log = () => {};

/** What the provider received: one parsed body per request. */
const requests: Array<{ messages?: Array<{ role: string; content: unknown }> }> = [];
const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        requests.push(body);
        const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({
            id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm1',
            choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
        if (body.stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(chunk({ role: 'assistant', content: 'FRESH-ANSWER' }, null));
            res.write(chunk({}, 'stop'));
            res.end('data: [DONE]\n\n');
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
            id: 'x', object: 'chat.completion', created: 1, model: 'm1',
            choices: [{ index: 0, message: { role: 'assistant', content: 'FRESH-ANSWER' }, finish_reason: 'stop' }],
        }));
    });
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
const port = (server.address() as { port: number }).port;
after(() => {
    server.close();
    Object.assign(console, quiet);
});

const chatStore = await import('../src/services/trade/chatStore');
const { createChatTurnRunner } = await import('../src/services/trade/chatTurnRunner');
const { __clearPacketCacheForTests } = await import('../src/services/trade/chatTurn/chartContext');
const revert = await import('../src/services/trade/turnRevertStore');
const { parkById, unparkById } = await import('../src/utils/messageVersions');
const { MessageRole } = await import('../src/types/enums');
type Deps = Parameters<typeof createChatTurnRunner>[0];
type Msg = NonNullable<Deps['conversationRows']>[number];

const provider: ProviderConfig = {
    id: 'p1', name: 'P', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1`, apiFormat: 'chat_completions',
    isEnabled: true, isBuiltIn: false, models: ['m1'], selectedModel: 'm1', retryPolicy: 'off',
};

const THREAD = [
    { id: 'u1', role: 'user' as const, text: 'KEEP-Q1', tools: [] },
    { id: 'a1', role: 'ai' as const, text: 'KEEP-A1', tools: [] },
    { id: 'u2', role: 'user' as const, text: 'DROP-Q2', tools: [] },
    { id: 'a2', role: 'ai' as const, text: 'DROP-A2', tools: [] },
];

const asMessages = (rows: Array<{ id: string; role: 'user' | 'ai'; text: string }>): Msg[] => rows.map(r => ({
    id: r.id,
    role: r.role === 'user' ? MessageRole.USER : MessageRole.AI,
    text: r.text,
    createdAt: new Date(0).toISOString(),
}) as Msg);

const runnerFor = (sid: string, extra: Partial<Deps> = {}) => createChatTurnRunner({
    symbol: 'BTCUSDT', interval: '1h', effort: 'auto', selectedChatModel: '', allDrawings: [], trades: [],
    provider, configForSeat: () => provider, systemPromptFor: () => 'SYS', bots: [], activeId: sid,
    draft: '', sessions: [], attachments: [], attachedImages: () => [], clearAttachments: () => {},
    setDraft: () => {}, setContextAt: () => {},
    ...extra,
});

/** The turn's own request: the one that carries the new question. Each test
 *  asks its own question, because a previous test's fire-and-forget title call
 *  can land late and quote that test's words. */
const turnRequest = (question: string): string => {
    const hit = requests.map(r => JSON.stringify(r.messages ?? [])).find(s => s.includes(question));
    assert.ok(hit, `the provider received the turn carrying ${question}`);
    return hit;
};
const entriesOf = (sid: string) => chatStore.getSnapshot().sessions.find(s => s.id === sid)?.entries ?? [];
const texts = (sid: string) => entriesOf(sid).map(e => e.text);

describe('dock rewind — the send commits it', () => {
    beforeEach(() => {
        chatStore.__resetForTests();
        __clearPacketCacheForTests();
        requests.length = 0;
        onMarketFetch = null;
    });

    it('drops the rewound turns from the transcript and the request, and keeps the new exchange', async () => {
        const sid = chatStore.addSession({ kind: 'solo' });
        chatStore.mutate(sid, s => ({ ...s, entries: THREAD.map(e => ({ ...e })) }));
        revert.stageTurnRevert(sid, 'u2', 'DROP-Q2');

        await runnerFor(sid).send('NEW-Q1');

        assert.deepEqual(texts(sid), ['KEEP-Q1', 'KEEP-A1', 'NEW-Q1', 'FRESH-ANSWER'],
            'the rewound pair is gone and the new question and answer stayed');
        const sent = turnRequest('NEW-Q1');
        assert.ok(sent.includes('KEEP-A1'), 'turns before the rewind point are still history');
        assert.ok(!sent.includes('DROP-Q2') && !sent.includes('DROP-A2'), 'the model never sees the rewound turns');
        assert.equal(revert.getStagedTurnRevert(sid), null, 'the rewind is spent');
    });

    it('parks the rewound rows in the bound conversation, so the merge cannot bring them back', async () => {
        const sid = chatStore.addSession({ kind: 'solo', conversationId: 'c1' });
        // The thread lives in the conversation (asked on the Agents surface);
        // the dock session holds none of these rows itself.
        const parks: Array<{ conversationId: string; ids: readonly string[] }> = [];
        revert.stageTurnRevert(sid, 'u2', 'DROP-Q2');

        await runnerFor(sid, {
            conversationRows: asMessages(THREAD),
            activeConversationId: 'c1',
            onSyncConversation: () => 'c1',
            onSoloTurnCommit: () => {},
            onParkConversationRows: (conversationId, ids) => {
                parks.push({ conversationId, ids });
                return () => {};
            },
        }).send('NEW-Q2');

        assert.deepEqual(parks, [{ conversationId: 'c1', ids: ['u2', 'a2'] }]);
        const sent = turnRequest('NEW-Q2');
        assert.ok(sent.includes('KEEP-A1'));
        assert.ok(!sent.includes('DROP-Q2') && !sent.includes('DROP-A2'));
    });

    it('a bot session parks the rows of the bot thread it dimmed, in the active conversation', async () => {
        const sid = chatStore.addSession({ kind: 'solo', botId: 'b1' });
        const bot = {
            id: 'b1', name: 'Scout', providerId: 'p1', modelId: 'm1',
            avatar: { kind: 'auto' as const }, createdAt: new Date(0).toISOString(),
        };
        const thread = THREAD.map(e => ({ ...e, id: e.id.replace(/^(u|a)/, 'db$1') }));
        const parks: Array<{ conversationId: string; ids: readonly string[] }> = [];
        revert.stageTurnRevert(sid, 'dbu2', 'DROP-Q2');

        await runnerFor(sid, {
            bots: [bot],
            botThreadRows: asMessages(thread),
            activeConversationId: 'c9',
            onBotTurnCommit: () => {},
            onParkConversationRows: (conversationId, ids) => {
                parks.push({ conversationId, ids });
                return () => {};
            },
        }).send('NEW-Q3');

        assert.deepEqual(parks, [{ conversationId: 'c9', ids: ['dbu2', 'dba2'] }]);
        const sent = turnRequest('NEW-Q3');
        assert.ok(!sent.includes('DROP-Q2') && !sent.includes('DROP-A2'));
    });

    it('a bot chat saved by an older August parks the second copies it dimmed too', async () => {
        const sid = chatStore.addSession({ kind: 'solo', botId: 'b1' });
        chatStore.mutate(sid, s => ({ ...s, entries: THREAD.map(e => ({ ...e })) }));
        const bot = { id: 'b1', name: 'Scout', providerId: 'p1', modelId: 'm1', avatar: { kind: 'auto' as const }, createdAt: new Date(0).toISOString() };
        const saved = THREAD.map(e => ({ ...e, id: e.id.replace(/^(u|a)/, 'db$1-') }));
        const parked: string[] = [];
        revert.stageTurnRevert(sid, 'u2', 'DROP-Q2');

        await runnerFor(sid, {
            bots: [bot], botThreadRows: asMessages(saved), activeConversationId: 'c9', onBotTurnCommit: () => {},
            onParkConversationRows: (_conversation, ids) => { parked.push(...ids); return () => {}; },
        }).send('NEW-Q5');

        assert.deepEqual(parked.filter(id => id.startsWith('db')).sort(), ['dba-2', 'dbu-2']);
        const sent = turnRequest('NEW-Q5');
        assert.equal(sent.split('KEEP-A1').length - 1, 1, 'the model reads each kept turn once');
        assert.ok(!sent.includes('DROP-Q2') && !sent.includes('DROP-A2'));
    });

    it('a question asked twice keeps its earlier saved copy', async () => {
        const { savedIdsOf } = await import('../src/utils/agentThreads');
        const row = (id: string, text: string) => ({ id, role: /u/.test(id) ? 'user' : 'assistant', text });
        const saved = [row('dbu-1', 'BTC?'), row('dba-1', 'Up'), row('dbu-2', 'BTC?'), row('dba-2', 'Down')];
        assert.deepEqual(savedIdsOf(saved, [row('u1', 'BTC?'), row('a1', 'Up')], [row('u2', 'BTC?'), row('a2', 'Down')]), ['dbu-2', 'dba-2']);
    });

    it('a send stopped before the model was asked puts every turn back and re-stages the rewind', async () => {
        const sid = chatStore.addSession({ kind: 'solo', conversationId: 'c1' });
        chatStore.mutate(sid, s => ({ ...s, entries: THREAD.map(e => ({ ...e })) }));
        revert.stageTurnRevert(sid, 'u2', 'DROP-Q2');
        let unparked = 0;
        let draft = '';
        // Stop arrives during the network-bound packet fetch.
        onMarketFetch = () => chatStore.getController(sid)?.abort();

        await runnerFor(sid, {
            conversationRows: asMessages(THREAD),
            activeConversationId: 'c1',
            onSyncConversation: () => 'c1',
            onSoloTurnCommit: () => {},
            setDraft: v => { draft = v; },
            onParkConversationRows: () => () => { unparked++; },
        }).send('NEW-Q4');

        assert.deepEqual(texts(sid), ['KEEP-Q1', 'KEEP-A1', 'DROP-Q2', 'DROP-A2'], 'nothing was lost');
        assert.equal(unparked, 1, 'the conversation rows came back too');
        assert.equal(revert.getStagedTurnRevert(sid)?.entryId, 'u2', 'the rewind is staged again — Undo still works');
        assert.equal(draft, 'NEW-Q4', 'the trader keeps the words they were about to send');
        assert.equal(requests.length, 0, 'no request left');
    });

    it('a refused send leaves the rewind staged and the thread untouched', async () => {
        const sid = chatStore.addSession({ kind: 'solo' });
        chatStore.mutate(sid, s => ({ ...s, entries: THREAD.map(e => ({ ...e })) }));
        revert.stageTurnRevert(sid, 'u2', 'DROP-Q2');
        chatStore.beginRun(sid, new AbortController()); // the session is already answering

        await runnerFor(sid).send('NEW-Q5');

        assert.deepEqual(texts(sid), ['KEEP-Q1', 'KEEP-A1', 'DROP-Q2', 'DROP-A2']);
        assert.equal(revert.getStagedTurnRevert(sid)?.entryId, 'u2');
    });

    it('Undo before sending restores everything (nothing was trimmed at stage time)', async () => {
        const sid = chatStore.addSession({ kind: 'solo' });
        chatStore.mutate(sid, s => ({ ...s, entries: THREAD.map(e => ({ ...e })) }));
        revert.stageTurnRevert(sid, 'u2', 'DROP-Q2');
        assert.deepEqual(texts(sid), ['KEEP-Q1', 'KEEP-A1', 'DROP-Q2', 'DROP-A2'], 'staging is a preview only');
        assert.equal(revert.clearTurnRevert(sid), true);

        await runnerFor(sid).send('NEW-Q6');

        assert.deepEqual(texts(sid), ['KEEP-Q1', 'KEEP-A1', 'DROP-Q2', 'DROP-A2', 'NEW-Q6', 'FRESH-ANSWER']);
        assert.ok(turnRequest('NEW-Q6').includes('DROP-A2'), 'an undone rewind sends the whole thread');
    });
});

describe('dock rewind — pure pieces', () => {
    it('splitAtRevert drops the target and after, and nothing on a stale id', () => {
        const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
        assert.deepEqual(revert.splitAtRevert(rows, 'b'), { kept: [{ id: 'a' }], rewound: [{ id: 'b' }, { id: 'c' }] });
        assert.deepEqual(revert.splitAtRevert(rows, 'gone'), { kept: rows, rewound: [] });
        // Same boundary rule as the dimming: what is dimmed is what is dropped.
        const staged = revert.stageTurnRevert('pure', 'b', 'x');
        assert.deepEqual(rows.filter(r => revert.isEntryDimmedByRevert(rows, r.id, staged)).map(r => r.id), ['b', 'c']);
        revert.clearTurnRevert('pure');
    });

    it('parkById parks a non-suffix subset, and unparkById puts back only that tail', () => {
        const live = [{ id: 'u1' }, { id: 'x' }, { id: 'u2' }, { id: 'y' }, { id: 'a2' }];
        const older = { afterId: 'z', at: 1, rows: [{ id: 'old' }] };
        const parked = parkById(live, new Set(['u2', 'a2']), 5);
        assert.deepEqual(parked.keep.map(r => r.id), ['u1', 'x', 'y']);
        assert.deepEqual(parked.parked?.rows, [{ id: 'u2' }, { id: 'a2' }]);
        assert.equal(parked.parked?.afterId, 'x');
        assert.equal(parkById(live, new Set(['nope'])).parked, null);

        const back = unparkById(parked.keep, [older, parked.parked!], new Set(['u2', 'a2']));
        assert.deepEqual(back.live.map(r => r.id), ['u1', 'x', 'u2', 'y', 'a2'], 'each row returns to where it was');
        assert.deepEqual(back.parked, [older], 'an older parked tail stays parked');

        // A row that arrived after the park stays after the restored ones; an
        // anchor deleted in the meantime falls back to the end.
        const grown = unparkById([...parked.keep, { id: 'z2' }], [parked.parked!], new Set(['u2']));
        assert.deepEqual(grown.live.map(r => r.id), ['u1', 'x', 'u2', 'y', 'a2', 'z2']);
        const lost = unparkById(parked.keep.filter(r => r.id !== 'x'), [parked.parked!], new Set(['u2']));
        assert.deepEqual(lost.live.map(r => r.id), ['u1', 'y', 'u2', 'a2'], 'parked rows keep their own order');
    });
});

describe('dock rewind — one consumer', () => {
    it('only the turn runner commits a staged rewind', () => {
        const root = path.resolve(import.meta.dirname, '..', 'src');
        const callers: string[] = [];
        const walk = (dir: string): void => {
            for (const name of readdirSync(dir)) {
                const full = path.join(dir, name);
                if (statSync(full).isDirectory()) walk(full);
                else if (/\.(ts|tsx)$/.test(name) && /\bcommitTurnRevert\(/.test(readFileSync(full, 'utf8'))) {
                    callers.push(path.relative(root, full).replace(/\\/g, '/'));
                }
            }
        };
        walk(root);
        assert.deepEqual(callers.sort(), ['services/trade/chatTurnRunner.ts', 'services/trade/turnRevertStore.ts']);
    });
});
