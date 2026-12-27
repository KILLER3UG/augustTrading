/** The Chat composer's slash commands answer in the conversation, or say they are not one. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageRole, type Message } from '../src/types';

const { isDreamCommand, runDiagnosticCommand } = await import('../src/hooks/analysisPipeline/slashCommands');

const harness = (messages: Message[]) => {
    const ref = { current: messages };
    const seen = { cleared: 0, conversationId: undefined as string | null | undefined };
    return {
        ref, seen,
        deps: {
            readyConfigs: [],
            messagesRef: ref,
            updateMessages: (fn: (prev: Message[]) => Message[], id?: string | null) => { ref.current = fn(ref.current); seen.conversationId = id; },
            activeConversationId: 'conv-1',
            clearComposer: () => { seen.cleared += 1; },
            isGlobalMemoryEnabled: false,
            isStrategiesEnabled: false,
        },
    };
};

const AT = '2026-01-01T00:00:00.000Z';
const turn = (i: number): Message[] => [
    { id: `u${i}`, role: MessageRole.USER, text: `question ${i}`, createdAt: AT },
    { id: `a${i}`, role: MessageRole.AI, text: `answer ${i}`, createdAt: AT },
];

test('ordinary text and lookalikes are not commands, and nothing is written', async () => {
    for (const text of ['analyze BTC', '/plan buy BTC', '/contextual', 'say /compact', '/dream']) {
        const h = harness([]);
        assert.equal(await runDiagnosticCommand(text, h.deps), false, text);
        assert.equal(h.ref.current.length, 0);
        assert.equal(h.seen.cleared, 0);
    }
    assert.equal(isDreamCommand('/dream'), true);
    assert.equal(isDreamCommand('/dreamy'), false);
});

test('/compact with nothing old enough answers in the thread and keeps every message', async () => {
    const h = harness(turn(1));
    assert.equal(await runDiagnosticCommand('/compact', h.deps), true);
    assert.deepEqual(h.ref.current.slice(0, 2).map(m => m.id), ['u1', 'a1']);
    assert.equal(h.ref.current[2].text, '/compact');
    assert.match(h.ref.current[3].toolEvents?.[0] ?? '', /^Compact · /);
    assert.equal(h.seen.cleared, 1);
    assert.equal(h.seen.conversationId, 'conv-1');
});

test('/compact replaces older turns with one checkpoint and keeps the recent ones', async () => {
    const h = harness([1, 2, 3, 4, 5, 6].flatMap(turn));
    assert.equal(await runDiagnosticCommand('/compact focus on BTC', h.deps), true);
    assert.ok(h.ref.current.length < 12);
    assert.ok(h.ref.current[0].compactReceipt?.undoId, 'the checkpoint can be undone');
    assert.equal(h.ref.current.at(-1)?.id, 'a6');
});
