/**
 * The background compaction digest must land on the conversation it
 * summarises.
 *
 * `useBackgroundCompaction` reports `onSummary(summary, conversationId)`; the
 * conversation store writes `setThreadSummary(conversationId, threadSummary)`.
 * App used to hand the store's writer straight to the hook, so every digest
 * was keyed by its own text, matched no conversation, and was never saved.
 * This mounts the REAL store (`useConversations`) and the REAL compaction hook
 * (`useConversationCompaction`) wired the way App wires them, in a jsdom
 * document, with only the model call injected.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import React, { act, useEffect } from 'react';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
Object.defineProperty(g, 'navigator', { configurable: true, value: dom.window.navigator });
g.HTMLElement = dom.window.HTMLElement;
g.Node = dom.window.Node;
g.Event = dom.window.Event;
g.localStorage = dom.window.localStorage;
g.sessionStorage = dom.window.sessionStorage;
g.IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import('react-dom/client');
const { useConversations } = await import('../src/hooks/useConversations');
const { useConversationCompaction } = await import('../src/hooks/useConversationCompaction');
const { MessageRole } = await import('../src/types');
type Conversation = import('../src/types').Conversation;
type ProviderConfig = import('../src/types/provider').ProviderConfig;

/** A well-formed digest: the four headings are the job's contract
 *  (`contextCompactionJob` › `COMPACTION_HEADINGS`). */
const DIGEST = [
    '## Symbols', 'none named',
    '## Decisions', 'BTC long thesis, stop under 60k, two targets.',
    '## Open tasks', 'none',
    '## Other context', 'none',
].join('\n');

/** A small window, so a short thread already sits past the 90% trigger. */
const provider: ProviderConfig = {
    id: 'p1', name: 'Test', apiKey: '', baseUrl: '', apiFormat: 'chat_completions',
    isEnabled: true, isBuiltIn: false, models: ['m1'], selectedModel: 'm1',
    contextWindowTokens: 1_000,
};

// Only the fields the store and the compaction path read; the cast keeps the
// fixture to what this test is about.
const thread = {
    id: 'conv-1',
    timestamp: 1,
    messages: Array.from({ length: 20 }, (_, i) => ({
        id: `m${i}`,
        role: i % 2 === 0 ? MessageRole.USER : MessageRole.AI,
        text: `turn ${i} `.padEnd(400, 'x'),
        timestamp: i + 1,
    })),
} as unknown as Conversation;

let latest: Conversation[] = [];

const Harness: React.FC = () => {
    const {
        conversationHistory, setConversationHistory, setActiveConversationId,
        activeConversationId, activeConversation, messages, setThreadSummary,
    } = useConversations();
    latest = conversationHistory;
    useEffect(() => {
        setConversationHistory([thread]);
        setActiveConversationId(thread.id);
    }, [setConversationHistory, setActiveConversationId]);
    // Exactly App's wiring, with the model call injected.
    useConversationCompaction({
        activeConversationId,
        messages,
        existingSummary: activeConversation?.threadSummary,
        setThreadSummary,
        busy: false,
        readyProviders: [provider],
        selectedChatModel: '',
        activeModelPairValue: '',
        complete: async () => DIGEST,
    });
    return null;
};

describe('background compaction wiring', () => {
    it('stores the digest on the conversation it summarises', async () => {
        const container = dom.window.document.createElement('div');
        dom.window.document.body.appendChild(container);
        const root = createRoot(container);
        await act(async () => { root.render(React.createElement(Harness)); });
        // jsdom has no requestIdleCallback, so the hook runs on a 1.5s timer.
        await act(async () => { await new Promise(r => setTimeout(r, 1_800)); });
        const conv = latest.find(c => c.id === thread.id);
        act(() => { root.unmount(); });
        assert.ok(conv, 'the seeded conversation is in the store');
        assert.ok(conv.threadSummary && conv.threadSummary.includes('BTC long thesis'),
            `the digest is stored on conv-1 (threadSummary=${JSON.stringify(conv.threadSummary)})`);
        assert.equal(latest.length, 1, 'no phantom conversation was written');
    });
});
