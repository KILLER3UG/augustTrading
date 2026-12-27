/**
 * A chat panel in real React, with the real queue, turn runner, chat store and conversation sync. The provider is a
 * fake, and only the panel's own JSX is left out.
 */
import { after } from 'node:test';
import http from 'node:http';
import { createRequire } from 'node:module';

import { installDocumentShim, installStorageShim, installWindowShim } from './testEnvironment';
import type { Conversation, Message } from '../../src/types';
import type { ProviderConfig } from '../../src/types/provider';
import type { AgentBot } from '../../src/services/agents/agentRoster';
import type { SendOptions } from '../../src/hooks/useChatAttachments';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const { storage } = installStorageShim();
installWindowShim({ localStorage: storage, animationFrame: true, forwardTimerArgs: true });
installDocumentShim({ visibilityState: true });
// Market data fails, but not at once: there is time to press Stop.
(globalThis as { fetch: typeof fetch }).fetch = async () => { await new Promise(r => setTimeout(r, 10)); return new Response('{}', { status: 500 }); };
const quiet = { warn: console.warn, error: console.error, log: console.log };
Object.assign(console, { warn: () => {}, error: () => {}, log: () => {} });

export const asked: Array<{ question: string; raw: string }> = [];
/** `answering`: called while an answer is held back. `rows`: what the panel shows. */
export const live: { answering: ((question: string) => void) | null; rows: string[]; saved: Conversation[] } = { answering: null, rows: [], saved: [] };
const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
        const question = [...raw.matchAll(/ASK-\w+/g)].at(-1)?.[0] ?? '';
        if (!raw.includes('You name trading conversations')) { asked.push({ question, raw }); live.answering?.(question); }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        setTimeout(() => res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: `RE ${question}` }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`), 15);
    });
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
after(() => { server.close(); Object.assign(console, quiet); });

export const chatStore = await import('../../src/services/trade/chatStore');
export const inbox = await import('../../src/services/trade/composerInboxStore');
export const queued = await import('../../src/services/trade/queuedFollowUp');
const { useQueuedFollowUp } = await import('../../src/hooks/useQueuedFollowUp');
const { useDockConversationSync } = await import('../../src/hooks/useDockConversationSync');
const { createChatTurnRunner } = await import('../../src/services/trade/chatTurnRunner');
const { setAgentChartSink } = await import('../../src/services/infrastructure/agentChartSink');
const { entriesForSession } = await import('../../src/services/trade/chatThread');
const dom = new JSDOM('<div></div>');
Object.assign(globalThis, { document: dom.window.document });
for (const k of ['HTMLElement', 'HTMLIFrameElement', 'Node', 'Element'] as const) {
    Object.assign(globalThis, { [k]: dom.window[k] }); Object.assign(globalThis.window, { [k]: dom.window[k] });
}
const { createElement, useCallback, useEffect, useState, useSyncExternalStore } = await import('react');
const { createRoot } = await import('react-dom/client');

export const provider: ProviderConfig = {
    id: 'p1', name: 'P', apiKey: 'k', baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    apiFormat: 'chat_completions', isEnabled: true, isBuiltIn: false, models: ['m1'], selectedModel: 'm1', retryPolicy: 'off',
};
type Send = (raw: string, retryOf?: string, opts?: SendOptions) => Promise<void>;
let currentSend: Send | null = null;
export const send: Send = (...args) => currentSend!(...args);
type Sync = ReturnType<typeof useDockConversationSync>;
const Panel = ({ messages, open, sync, bots }: { messages: Message[]; open: string; sync: Sync; bots: AgentBot[] }): null => {
    const snap = useSyncExternalStore(chatStore.subscribe, chatStore.getSnapshot, chatStore.getSnapshot);
    const runner = createChatTurnRunner({
        symbol: 'BTCUSDT', interval: '1h', effort: 'auto', selectedChatModel: '', allDrawings: [], trades: [],
        provider, configForSeat: () => provider, systemPromptFor: () => 'SYS', bots, activeId: snap.activeId, draft: '', sessions: snap.sessions,
        attachments: [], attachedImages: () => [], clearAttachments: () => {}, setDraft: () => {}, setContextAt: () => {},
        conversationRows: messages, activeConversationId: open, onSyncConversation: sync.ensureDockTurnConversation, onSoloTurnCommit: sync.commitSoloChatTurn,
        botThreadRows: sync.tradeBotThread, onBotTurnCommit: sync.commitDockBotTurn,
    });
    // `/plan` as the panel sends it: plan mode on for that turn, then off.
    currentSend = async (raw, retryOf, opts) => {
        if (!raw.startsWith('/plan ')) return runner.send(raw, retryOf, opts);
        chatStore.setPlanMode(true, snap.activeId);
        try { await runner.send(raw.slice(6), retryOf, opts); } finally { chatStore.setPlanMode(false, snap.activeId); }
    };
    const session = snap.sessions.find(s => s.id === snap.activeId)!;
    live.rows = entriesForSession(session.entries, session.botId ? sync.tradeBotThread : messages).map(e => `${e.role} ${e.text}`);
    // The panel's two agent effects: it says what it shows, and an idle chat
    // answers the signals that are its own.
    useEffect(() => setAgentChartSink({ run: runner.runAgentChartTool, symbol: 'BTCUSDT', interval: '1h', chat: snap.activeId, conversationId: open }));
    useEffect(() => {
        if (snap.running[snap.activeId]) return;
        const mine = chatStore.takeHarnessSignals(snap.activeId);
        if (mine.length > 0) void runner.runHarnessTurn(mine.map(s => s.text).join('\n\n'), mine.some(s => s.fullAnalysis));
    });
    useQueuedFollowUp(session, true, { symbol: 'BTCUSDT', interval: '1h', conversationId: open }, send);
    return null;
};
const App = ({ initial, first, bots }: { initial: Conversation[]; first: string; bots: AgentBot[] }) => {
    const [history, setHistory] = useState(initial);
    const [open, setOpen] = useState<string>(first);
    live.saved = history;
    const activeConversation = history.find(c => c.id === open);
    const messages = activeConversation?.messages ?? [];
    const updateMessages = useCallback((fn: (m: Message[]) => Message[], id?: string) => setHistory(p => p.map(c => (c.id === (id ?? open) ? { ...c, messages: fn(c.messages) } : c))), [open]);
    const sync = useDockConversationSync({
        conversationHistory: history, setConversationHistory: setHistory, activeConversationId: open, setActiveConversationId: setOpen,
        activeConversation, messages, updateMessages, handleLoadConversation: setOpen, bots,
    } as unknown as Parameters<typeof useDockConversationSync>[0]);
    return createElement(Panel, { messages, open, sync, bots });
};
export const conversation = (id: string, texts: string[] = []): Conversation => ({
    id, title: id, timestamp: Date.now(),
    messages: texts.map((text, i) => ({ id: `${id}-${i}`, role: i % 2 ? 'assistant' : 'user', text, createdAt: new Date().toISOString() })),
} as unknown as Conversation);
export const chat = (conversationId: string): string => chatStore.addSession({ kind: 'solo', conversationId, symbol: 'BTCUSDT', interval: '1h' });
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export const until = async (done: () => boolean): Promise<void> => { for (let i = 0; i < 500 && !done(); i += 1) await sleep(10); await sleep(40); };
export const busy = (sid: string): boolean => !!chatStore.getSnapshot().running[sid];
export const queueOf = (sid: string): string[] => inbox.getComposerInbox(sid).items.map(i => i.text);
export const withPanel = async (initial: Conversation[], first: string, body: () => Promise<void>, bots: AgentBot[] = []): Promise<void> => {
    const root = createRoot(document.createElement('div'));
    currentSend = null;
    root.render(createElement(App, { initial, first, bots }));
    await until(() => currentSend !== null);
    try { await body(); } finally { root.unmount(); }
};
export const resetPanel = (): void => { chatStore.__resetForTests(); inbox.clearComposerInbox(); asked.length = 0; live.answering = null; live.rows = []; };
