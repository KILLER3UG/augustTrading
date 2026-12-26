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
(dom.window as unknown as Record<string, unknown>).requestIdleCallback = (cb: (d: { timeRemaining: () => number }) => void) =>
    dom.window.setTimeout(() => cb({ timeRemaining: () => 50 }), 5);
(dom.window as unknown as Record<string, unknown>).cancelIdleCallback = (id: number) => dom.window.clearTimeout(id);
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
const { useBackgroundCompaction } = await import('../src/hooks/useBackgroundCompaction');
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
        await act(async () => { await new Promise(r => setTimeout(r, 60)); });
        const conv = latest.find(c => c.id === thread.id);
        act(() => { root.unmount(); });
        assert.ok(conv, 'the seeded conversation is in the store');
        assert.ok(conv.threadSummary && conv.threadSummary.includes('BTC long thesis'),
            `the digest is stored on conv-1 (threadSummary=${JSON.stringify(conv.threadSummary)})`);
        assert.equal(latest.length, 1, 'no phantom conversation was written');
    });

    it('holds a digest computed below the trigger and uses it at the trigger without a second model call', async () => {
        const turns = (n: number) => Array.from({ length: n }, (_, i) => ({
            role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
            content: `turn ${i} `.padEnd(200, 'x'),
        }));
        let calls = 0;
        const complete = async (): Promise<string> => { calls += 1; return DIGEST; };
        const landed: string[] = [];
        const onSummary = (summary: string): void => { landed.push(summary); };
        const Probe: React.FC<{ messages: ReturnType<typeof turns> }> = ({ messages }) => {
            useBackgroundCompaction({
                conversationId: 'conv-pre', messages, windowTokens: 1_000, busy: false, complete, onSummary,
            });
            return null;
        };
        const root = createRoot(dom.window.document.createElement('div'));
        const settle = async (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });

        await act(async () => { root.render(React.createElement(Probe, { messages: turns(12) })); });
        await settle(60);
        assert.equal(calls, 1, 'the precompute reaches the model below the 90% trigger');
        assert.equal(landed.length, 0, 'nothing is applied before the trigger');

        // Another turn still below the trigger must neither drop nor repeat it.
        await act(async () => { root.render(React.createElement(Probe, { messages: turns(14) })); });
        await settle(60);
        assert.equal(calls, 1);

        await act(async () => { root.render(React.createElement(Probe, { messages: turns(24) })); });
        act(() => { root.unmount(); });
        assert.deepEqual(landed, [DIGEST]);
        assert.equal(calls, 1, 'crossing the trigger spends no second call');
    });

    it('never applies a held digest once the rows it covers were rewound', async () => {
        const row = (tag: string, i: number) => ({
            role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
            content: `${tag} ${i} `.padEnd(200, 'x'),
        });
        const turns = (n: number) => Array.from({ length: n }, (_, i) => row('turn', i));
        const summarized: string[][] = [];
        const complete = async (prompt: string): Promise<string> => {
            summarized.push(prompt.match(/(turn|branch) \d+/g) ?? []);
            return DIGEST;
        };
        const Probe: React.FC<{ messages: ReturnType<typeof turns> }> = ({ messages }) => {
            useBackgroundCompaction({
                conversationId: 'conv-rewound', messages, windowTokens: 1_000, busy: false, complete, onSummary: () => {},
            });
            return null;
        };
        const root = createRoot(dom.window.document.createElement('div'));
        const settle = async (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });

        await act(async () => { root.render(React.createElement(Probe, { messages: turns(12) })); });
        await settle(60);
        assert.equal(summarized.length, 1, 'the precompute ran over turns 0..3');

        // Rewound to turn 2, then a different branch grows past the trigger.
        const branched = [...turns(2), ...Array.from({ length: 22 }, (_, i) => row('branch', i + 2))];
        await act(async () => { root.render(React.createElement(Probe, { messages: branched })); });
        await settle(60);
        act(() => { root.unmount(); });
        assert.equal(summarized.length, 2, 'the held digest of rewound turns is not used; a fresh one is made');
        assert.ok(summarized[1].includes('branch 2'), 'the fresh digest covers the new branch');
    });

    it('keeps a held digest when only a recent turn it does not cover was edited', async () => {
        const turns = (n: number) => Array.from({ length: n }, (_, i) => ({
            role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
            content: `turn ${i} `.padEnd(200, 'x'),
        }));
        let calls = 0;
        const complete = async (): Promise<string> => { calls += 1; return DIGEST; };
        const Probe: React.FC<{ messages: ReturnType<typeof turns> }> = ({ messages }) => {
            useBackgroundCompaction({
                conversationId: 'conv-recent-edit', messages, windowTokens: 1_000, busy: false, complete, onSummary: () => {},
            });
            return null;
        };
        const root = createRoot(dom.window.document.createElement('div'));
        const settle = async (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
        await act(async () => { root.render(React.createElement(Probe, { messages: turns(12) })); });
        await settle(60);
        assert.equal(calls, 1);
        // Turn 10 was in the kept-recent tail, not in the digest; regenerating it
        // does not make the digest wrong.
        const edited = turns(24).map((m, i) => (i === 10 ? { ...m, content: 'regenerated '.padEnd(200, 'y') } : m));
        await act(async () => { root.render(React.createElement(Probe, { messages: edited })); });
        await settle(60);
        act(() => { root.unmount(); });
        assert.equal(calls, 1, 'the held digest is used; no second call');
    });

    it('does not hand a still-running precompute of rewound rows to the trigger', async () => {
        const row = (tag: string, i: number) => ({
            role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
            content: `${tag} ${i} `.padEnd(200, 'x'),
        });
        const turns = (n: number) => Array.from({ length: n }, (_, i) => row('turn', i));
        const OLD = DIGEST.replace('BTC long thesis', 'OLD branch thesis');
        let calls = 0;
        // The precompute is slow: it is still waiting on the model when the
        // trader rewinds and crosses the trigger.
        const complete = async (): Promise<string> => {
            calls += 1;
            if (calls === 1) { await new Promise(r => setTimeout(r, 120)); return OLD; }
            return DIGEST;
        };
        const landed: string[] = [];
        const Probe: React.FC<{ messages: ReturnType<typeof turns> }> = ({ messages }) => {
            useBackgroundCompaction({
                conversationId: 'conv-inflight', messages, windowTokens: 1_000, busy: false, complete,
                onSummary: (s: string) => { landed.push(s); },
            });
            return null;
        };
        const root = createRoot(dom.window.document.createElement('div'));
        const settle = async (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });

        await act(async () => { root.render(React.createElement(Probe, { messages: turns(12) })); });
        await settle(60);
        assert.equal(calls, 1, 'the precompute is running');
        const branched = [...turns(2), ...Array.from({ length: 22 }, (_, i) => row('branch', i + 2))];
        await act(async () => { root.render(React.createElement(Probe, { messages: branched })); });
        await settle(220);
        act(() => { root.unmount(); });
        assert.deepEqual(landed, [DIGEST], 'only the digest of the current rows lands');
    });

    it('does not spend its failure budget on a thread too short to summarize', async () => {
        const turns = (n: number) => Array.from({ length: n }, (_, i) => ({
            role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
            content: `turn ${i} `.padEnd(200, 'x'),
        }));
        let calls = 0;
        const complete = async (): Promise<string> => { calls += 1; return DIGEST; };
        const Probe: React.FC<{ messages: ReturnType<typeof turns> }> = ({ messages }) => {
            useBackgroundCompaction({
                conversationId: 'conv-short', messages, windowTokens: 1_000, busy: false, complete, onSummary: () => {},
            });
            return null;
        };
        const root = createRoot(dom.window.document.createElement('div'));
        const settle = async (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
        for (const n of [9, 10, 11, 12]) {
            await act(async () => { root.render(React.createElement(Probe, { messages: turns(n) })); });
            await settle(60);
        }
        act(() => { root.unmount(); });
        assert.equal(calls, 1, 'the first thread long enough to summarize still gets its precompute');
    });
});
