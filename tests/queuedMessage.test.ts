/**
 * A message queued while August answers is sent when the answer is done.
 * (Seen in the running app, 2026-12-23: it left the queue while the run still
 * counted as busy, so the send refused it and it was gone.)
 */
import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';
import type { ProviderConfig } from '../src/types/provider';

const { storage } = installStorageShim();
installWindowShim({ localStorage: storage, animationFrame: true, forwardTimerArgs: true });
installDocumentShim({ visibilityState: true });
(globalThis as { fetch: typeof fetch }).fetch = async () => new Response('{}', { status: 500 });
const quiet = { warn: console.warn, error: console.error, log: console.log };
Object.assign(console, { warn: () => {}, error: () => {}, log: () => {} });

/** Called while the provider holds an answer back: the trader acts meanwhile. */
let whileAnswering: ((question: string) => void) | null = null;
const asked: string[] = [];
const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
        const question = [...raw.matchAll(/ASK-\w+/g)].at(-1)?.[0] ?? '';
        const isTitle = raw.includes('You name trading conversations');
        if (!isTitle) { asked.push(question); whileAnswering?.(question); }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        setTimeout(() => res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: `RE ${question}` }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`), 40);
    });
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
after(() => { server.close(); Object.assign(console, quiet); });

const chatStore = await import('../src/services/trade/chatStore');
const inbox = await import('../src/services/trade/composerInboxStore');
const queued = await import('../src/services/trade/queuedFollowUp');
const { createChatTurnRunner } = await import('../src/services/trade/chatTurnRunner');
const { useRunAnalysisFromChat } = await import('../src/hooks/useRunAnalysisFromChat');

const provider: ProviderConfig = {
    id: 'p1', name: 'P', apiKey: 'k', baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    apiFormat: 'chat_completions', isEnabled: true, isBuiltIn: false, models: ['m1'], selectedModel: 'm1', retryPolicy: 'off',
};
const composerCleared: string[] = [];
const runner = createChatTurnRunner({
    symbol: 'BTCUSDT', interval: '1h', effort: 'auto', selectedChatModel: '', allDrawings: [], trades: [],
    provider, configForSeat: () => provider, systemPromptFor: () => 'SYS', bots: [], activeId: '', draft: '', sessions: [],
    attachments: [], attachedImages: () => [], clearAttachments: () => { composerCleared.push('pictures'); },
    setDraft: () => { composerCleared.push('draft'); }, setContextAt: () => {},
});
/** The panel on screen: it looks again whenever the chat or the queue changes. */
let panelOpen = true;
let panelSend = (text: string): Promise<void> => runner.send(text, undefined, { held: [] });
const look = (): void => { if (panelOpen) setTimeout(() => { if (panelOpen) queued.sendReleased(chatStore.getActiveId(), t => panelSend(t)); }, 0); };
queued.subscribeQueued(look);
const settle = async (until: () => boolean): Promise<void> => {
    for (let i = 0; i < 500 && !until(); i += 1) await new Promise(r => setTimeout(r, 20));
    await new Promise(r => setTimeout(r, 120));
};
const queueOf = (sid: string) => inbox.getComposerInbox(sid).items.map(i => i.text);
const textsOf = (sid: string) => chatStore.getSnapshot().sessions.find(s => s.id === sid)?.entries.map(e => e.text);

describe('a message queued while August answers', () => {
    let sid = '';
    beforeEach(() => {
        chatStore.__resetForTests(); inbox.clearComposerInbox();
        chatStore.subscribe(look);
        panelOpen = true; panelSend = text => runner.send(text, undefined, { held: [] });
        asked.length = 0; composerCleared.length = 0; whileAnswering = null;
        sid = chatStore.addSession({ kind: 'solo' });
    });

    it('is sent when the answer is done, each in turn, and leaves the message box alone', async () => {
        whileAnswering = q => { if (q === 'ASK-one') { inbox.enqueueComposerInbox('ASK-two', 'queue', sid); inbox.enqueueComposerInbox('ASK-three', 'steer', sid); } };
        await runner.send('ASK-one');
        composerCleared.length = 0;
        await settle(() => asked.length >= 3 && !chatStore.getSnapshot().running[sid]);
        assert.deepEqual([...new Set(asked)], ['ASK-one', 'ASK-two', 'ASK-three']);
        assert.deepEqual(textsOf(sid), ['ASK-one', 'RE ASK-one', 'ASK-two', 'RE ASK-two', 'ASK-three', 'RE ASK-three']);
        assert.deepEqual(queueOf(sid), []);
        assert.deepEqual(composerCleared, [], 'what the trader is typing now is not wiped');
    });

    it('waits in its own chat when the trader has opened another', async () => {
        let other = '';
        whileAnswering = q => { if (q === 'ASK-one') { inbox.enqueueComposerInbox('ASK-two', 'queue', sid); other = chatStore.addSession({ kind: 'solo' }); } };
        await runner.send('ASK-one');
        await settle(() => !chatStore.getSnapshot().running[sid]);
        assert.deepEqual([asked, queueOf(sid), textsOf(other)], [['ASK-one'], ['ASK-two'], []], 'still waiting, and not in the other chat');
        chatStore.setActiveId(sid);
        await settle(() => asked.length >= 2 && !chatStore.getSnapshot().running[sid]);
        assert.deepEqual(textsOf(sid), ['ASK-one', 'RE ASK-one', 'ASK-two', 'RE ASK-two']);
    });

    it('is kept, not sent, when the trader pressed Stop', async () => {
        whileAnswering = () => { inbox.enqueueComposerInbox('ASK-two', 'queue', sid); chatStore.abortActive(); };
        await runner.send('ASK-one');
        await settle(() => !chatStore.getSnapshot().running[sid]);
        assert.deepEqual([asked, queueOf(sid)], [['ASK-one'], ['ASK-two']]);
    });

    it('waits while no panel is open, and is still held if a later run is stopped first', async () => {
        whileAnswering = q => { if (q === 'ASK-one') { inbox.enqueueComposerInbox('ASK-two', 'queue', sid); panelOpen = false; } };
        await runner.send('ASK-one');
        await settle(() => !chatStore.getSnapshot().running[sid]);
        assert.deepEqual([asked, queueOf(sid)], [['ASK-one'], ['ASK-two']], `nothing sends it from another screen; the chat says ${JSON.stringify(chatStore.getSnapshot().sessions.map(s => s.entries))}`);
        whileAnswering = q => { if (q === 'ASK-alert') { panelOpen = true; chatStore.abortActive(); } };
        await runner.send('ASK-alert');
        await settle(() => !chatStore.getSnapshot().running[sid]);
        assert.deepEqual([asked, queueOf(sid)], [['ASK-one', 'ASK-alert'], ['ASK-two']], 'the Stop holds it');
    });

    it('goes on after a queued command, which starts no run', async () => {
        const commands: string[] = [];
        panelSend = async text => { if (text.startsWith('/')) { commands.push(text); return; } await runner.send(text, undefined, { held: [] }); };
        whileAnswering = q => { if (q === 'ASK-one') { inbox.enqueueComposerInbox('/doctor', 'queue', sid); inbox.enqueueComposerInbox('ASK-two', 'queue', sid); } };
        await runner.send('ASK-one');
        await settle(() => asked.length >= 2 && !chatStore.getSnapshot().running[sid]);
        assert.deepEqual([commands, asked, queueOf(sid)], [['/doctor'], ['ASK-one', 'ASK-two'], []]);
    });

    for (const [name, outcome, sent] of [
        ['is sent after a Full analysis', { ok: true }, true],
        ['is kept after a stopped Full analysis', { ok: true, unanswered: true }, false],
        ['is kept after a failed Full analysis', { ok: false }, false],
    ] as const) {
        it(name, async () => {
            let analyse!: ReturnType<typeof useRunAnalysisFromChat>;
            const Host = (): null => {
                analyse = useRunAnalysisFromChat({
                    isAnalysisInProgress: false, readyProviders: [provider], activeConversationId: null,
                    handleSendMessage: async () => { inbox.enqueueComposerInbox('ASK-two', 'queue', sid); return outcome; },
                });
                return null;
            };
            renderToStaticMarkup(createElement(Host));
            await analyse('FULL', [], true).catch(() => {});
            await settle(() => !sent || (asked.length > 0 && !chatStore.getSnapshot().running[sid]));
            assert.deepEqual([asked, queueOf(sid)], sent ? [['ASK-two'], []] : [[], ['ASK-two']]);
        });
    }
});
