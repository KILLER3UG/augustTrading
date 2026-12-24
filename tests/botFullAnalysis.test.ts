/**
 * Full analysis pressed in a bot's own chat is answered by that bot, there.
 * (Seen in the running app, 2026-12-23: it went to the desk instead, without
 * the bot's persona, in another chat, and nothing said so.)
 */
import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';
import type { ProviderConfig } from '../src/types/provider';

const { storage } = installStorageShim();
installWindowShim({ localStorage: storage, animationFrame: true, forwardTimerArgs: true });
installDocumentShim({ visibilityState: true });
(globalThis as { fetch: typeof fetch }).fetch = async () => new Response('{}', { status: 500 });
const quiet = { warn: console.warn, error: console.error, log: console.log };
Object.assign(console, { warn: () => {}, error: () => {}, log: () => {} });

const requests: string[] = [];
const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
        requests.push(raw);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'READ' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
after(() => { server.close(); Object.assign(console, quiet); });

const chatStore = await import('../src/services/trade/chatStore');
const { createChatTurnRunner } = await import('../src/services/trade/chatTurnRunner');
type Deps = Parameters<typeof createChatTurnRunner>[0];

const provider: ProviderConfig = {
    id: 'p1', name: 'P', apiKey: 'k', baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    apiFormat: 'chat_completions', isEnabled: true, isBuiltIn: false, models: ['m1'], selectedModel: 'm1', retryPolicy: 'off',
};
const rex = { id: 'rex', name: 'Rex', providerId: 'p1', modelId: 'gone', createdAt: '' } as Deps['bots'][number];

/** The panel's wiring: a queued send goes back into the runner's own send. */
const press = async (session: { botId?: string }, configForSeat: Deps['configForSeat']) => {
    const sid = chatStore.addSession({ kind: 'solo', ...session });
    const toDesk: string[] = [];
    const runner = createChatTurnRunner({
        symbol: 'BTCUSDT', interval: '1h', effort: 'auto', selectedChatModel: '', allDrawings: [], trades: [],
        provider, configForSeat, systemPromptFor: bot => (bot ? `PERSONA OF ${bot.name}` : 'DESK'), bots: [rex], activeId: sid,
        draft: 'HELLO THERE', sessions: chatStore.getSnapshot().sessions, attachments: [], attachedImages: () => [],
        clearAttachments: () => {}, setDraft: () => {}, setContextAt: () => {},
        sendQueued: (raw, opts) => runner.send(raw, undefined, opts),
        onRunAnalysis: async prompt => { toDesk.push(prompt); },
    });
    await runner.runFullAnalysis();
    // The other request that quotes the question asks for a chat title.
    const asked = requests.filter(r => r.includes('HELLO THERE') && !r.includes('You name trading conversations'));
    const snap = chatStore.getSnapshot();
    return { toDesk, asked, active: snap.activeId === sid, chat: JSON.stringify(snap.sessions.find(s => s.id === sid)?.entries) };
};

describe('Full analysis in a bot chat', () => {
    beforeEach(() => { chatStore.__resetForTests(); requests.length = 0; });

    for (const [name, seat] of [['its model', () => provider], ['a stand-in when its model is gone', () => null]] as const) {
        it(`is the bot's own full analysis, on ${name}`, async () => {
            const { toDesk, asked, active, chat } = await press({ botId: 'rex' }, seat);
            assert.deepEqual(toDesk, [], 'the desk is not asked in its place');
            assert.ok(active, 'the trader stays in the bot chat');
            assert.ok(asked[0]?.includes('PERSONA OF Rex'), 'the bot answers as itself');
            assert.ok(asked[0].includes('FULL ANALYSIS REQUESTED'), 'and is told to look things up');
            assert.ok(chat?.includes('NOTHING LOOKED UP'), 'an answer from memory says so, as at the desk');
        });
    }

    it('still goes to the desk from an ordinary chat', async () => {
        assert.deepEqual((await press({}, () => provider)).toDesk, ['HELLO THERE']);
    });
});
