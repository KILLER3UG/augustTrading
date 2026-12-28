/**
 * An outside agent asks in a chosen chat, bot or new chat, and reads whole chats. Real bridge, turn runner and React;
 * the provider is a fake.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { asked, busy, chat, chatStore, conversation, resetPanel, send, sleep, until, withPanel } from './helpers/chatPanel';
import type { AgentBot } from '../src/services/agents/agentRoster';

const { handleAgentRequest, startAgentBridge } = await import('../src/services/infrastructure/agentBridgeService');
const { saveBot, getBots, removeBot } = await import('../src/services/agents/agentRoster');
const { setSavedChatsSource } = await import('../src/services/trade/savedChats');

const bot = (id: string, name: string): AgentBot => ({ id, name, title: name, description: '', providerId: 'p1', modelId: 'm1' }) as AgentBot;
const request = (method: string, params: Record<string, unknown>) => handleAgentRequest({ id: 'x', method, params, agent: 'tester', scope: 'full' });
type Answer = { sessionId: string; reply: string; entries: Array<{ role: string; text: string }> };
const ok = async (method: string, params: Record<string, unknown>): Promise<Answer> => {
    const res = await request(method, params);
    assert.ok(res.ok, res.ok ? '' : res.error);
    return (res as { result: Answer }).result;
};
const refused = async (params: Record<string, unknown>): Promise<string> => {
    const res = await request('desk.ask', { message: 'ASK-X', ...params });
    assert.ok(!res.ok);
    return res.ok ? '' : res.error;
};
const at = (hour: number): string => new Date(Date.UTC(2026, 11, 20, hour)).toISOString();
const said = (id: string, hour: number, role: string, text: string, botId?: string) => ({ id, role, text, createdAt: at(hour), ...(botId ? { botId, modelsUsed: { p1: 'm1' } } : {}) });
const saved = [conversation('c1', ['ASK-OLD1', 'answer one']), conversation('c2', ['ASK-OLD2', 'answer two']), conversation('c3', ['ASK-OLD3', 'answer three'])];
const onScreen = (): string => chatStore.getSnapshot().activeId;

describe('an agent asks and reads any chat', () => {
    beforeEach(() => {
        resetPanel();
        for (const b of getBots()) removeBot(b.id);
        startAgentBridge(() => []);
        setSavedChatsSource(() => saved);
    });

    it('asks a chat that is not on screen, and August answers there with its history', async () => {
        const one = chat('c1');
        const two = chat('c2');
        await withPanel(saved, 'c2', async () => {
            const res = await ok('desk.ask', { message: 'ASK-A', chat: one });
            assert.deepEqual([res.sessionId, res.reply, onScreen()], [one, 'RE ASK-A', one]);
            assert.match(asked[0].raw, /answer one/);
            assert.doesNotMatch(asked[0].raw, /answer two/);
            assert.equal(chatStore.getSnapshot().sessions.find(s => s.id === two)?.entries.length, 0);
        });
    });

    it('asks a saved conversation no chat is open for', async () => {
        chat('c2');
        await withPanel(saved, 'c2', async () => {
            await ok('desk.ask', { message: 'ASK-B', chat: 'c1' });
            assert.match(asked[0].raw, /answer one/);
        });
    });

    it('asks a bot by name in its own chat, and uses that chat again', async () => {
        chat('c1');
        saveBot(bot('b1', 'Scout'));
        await withPanel(saved, 'c1', async () => {
            const first = await ok('desk.ask', { message: 'ASK-C', bot: 'scout' });
            const again = await ok('desk.ask', { message: 'ASK-D', bot: 'b1' });
            assert.equal(again.sessionId, first.sessionId);
            assert.equal(chatStore.getSnapshot().sessions.find(s => s.id === first.sessionId)?.botId, 'b1');
            assert.match(asked[1].raw, /RE ASK-C/);
            const read = await ok('desk.read', { sessionId: first.sessionId });
            assert.deepEqual(read.entries.map(e => e.text), ['ASK-C', 'RE ASK-C', 'ASK-D', 'RE ASK-D']);
        }, [bot('b1', 'Scout')]);
    });

    it('starts a new chat, and a Full analysis must look the market up', async () => {
        const one = chat('c1');
        await withPanel(saved, 'c1', async () => {
            const res = await ok('desk.ask', { message: 'ASK-E', newChat: true, fullAnalysis: true });
            assert.notEqual(res.sessionId, one);
            const plain = await ok('desk.ask', { message: 'ASK-F', newChat: true });
            assert.notEqual(plain.sessionId, res.sessionId);
            const { FULL_ANALYSIS_MANDATE } = await import('../src/services/trade/chatSurface/grounding');
            const line = JSON.stringify(FULL_ANALYSIS_MANDATE.trim()).slice(1, 80);
            assert.ok(asked.find(a => a.question === 'ASK-E')?.raw.includes(line));
            assert.ok(!asked.find(a => a.question === 'ASK-F')?.raw.includes(line));
        });
    });

    it('waits for the answer to its own question when the chat is busy with the trader\'s', async () => {
        const one = chat('c1');
        await withPanel(saved, 'c1', async () => {
            const mine = send('ASK-MINE');
            await until(() => busy(one));
            const res = await ok('desk.ask', { message: 'ASK-G' });
            await mine;
            assert.equal(res.reply, 'RE ASK-G');
        });
    });

    it('says so when the trader stops its turn, and never hands over the answer to their next question', async () => {
        const one = chat('c1');
        await withPanel(saved, 'c1', async () => {
            const ask = ok('desk.ask', { message: 'ASK-H' }) as Promise<Answer & { error?: string }>;
            await until(() => busy(one));
            chatStore.getController(one)?.abort();
            const res = await ask;
            await send('ASK-NEXT');
            assert.equal(res.reply, '');
            assert.match(res.error ?? '', /stopped/);
        });
    });

    it('answers with the chat\'s saved history when its conversation is not open yet', async () => {
        const one = chat('c1');
        chat('c2');
        await withPanel(saved, 'c2', async () => {
            const { queueHarnessSignal } = chatStore;
            queueHarnessSignal('ASK-I', one);
            chatStore.setActiveId(one);
            await until(() => asked.length > 0);
            assert.match(asked[0].raw, /answer one/);
        });
    });

    it('refuses a card the group room on screen would not show', async () => {
        chat('c1');
        await withPanel(saved, 'c1', async () => {
            const room = chatStore.addSession({ kind: 'group', groupId: 'g1' });
            const res = await request('tools.call', { name: 'propose_risk_change', arguments: { target: 'riskPercent', value: 0.5, reason: 'x' } });
            assert.ok(!res.ok && /group room.*newChat/.test(res.error));
            assert.equal(chatStore.getSnapshot().sessions.find(s => s.id === room)?.entries.length, 0);
        });
    });

    it('reads a bot\'s turns from several conversations in the order they were said', async () => {
        saveBot(bot('b1', 'Scout'));
        const a = { ...conversation('a'), timestamp: 1, messages: [said('1', 1, 'user', 'mon q'), said('2', 1, 'assistant', 'mon a', 'b1'), said('5', 9, 'user', 'today q'), said('6', 9, 'assistant', 'today a', 'b1'), said('7', 10, 'user', 'desk question')] };
        const b = { ...conversation('b'), timestamp: 2, messages: [said('3', 5, 'user', 'tue q'), said('4', 5, 'assistant', 'tue a', 'b1')] };
        setSavedChatsSource(() => [a, b] as unknown as typeof saved);
        const sid = chatStore.addSession({ botId: 'b1' });
        const texts = (await ok('desk.read', { sessionId: sid })).entries.map(e => e.text);
        assert.deepEqual(texts.slice(0, 6), ['mon q', 'mon a', 'tue q', 'tue a', 'today q', 'today a']);
    });

    it('says what is wrong with a name it cannot find, and asks nobody', async () => {
        chat('c1');
        saveBot(bot('b1', 'Twin')); saveBot(bot('b2', 'Twin'));
        await withPanel(saved, 'c1', async () => {
            const before = chatStore.getSnapshot().sessions.length;
            assert.match(await refused({ chat: 'nope' }), /no chat "nope".*chats/);
            assert.match(await refused({ bot: 'nope' }), /no bot "nope".*bots/);
            assert.match(await refused({ bot: 'twin' }), /2 bots.*b1, b2/);
            assert.match(await refused({ bot: 'b1', newChat: true }), /choose one/);
            await sleep(100);
            assert.deepEqual([asked.length, chatStore.getSnapshot().sessions.length], [0, before]);
        });
    });

    it('lists and reads what was said on the Agents page too', async () => {
        const one = chat('c1');
        const read = await ok('desk.read', { sessionId: one });
        assert.deepEqual(read.entries.map(e => e.text), ['ASK-OLD1', 'answer one']);
        assert.deepEqual((await ok('desk.read', { sessionId: 'c3' })).entries.map(e => e.text), ['ASK-OLD3', 'answer three']);
        const res = await ok('tools.call', { name: 'desk_state', arguments: { section: 'chats' } }) as unknown as { content: string };
        const rows = JSON.parse(res.content).rows as Array<{ id: string; messages: number }>;
        assert.deepEqual(rows.filter(r => r.id === one || r.id === 'c3').map(r => r.messages), [2, 2]);
        assert.ok(!rows.some(r => r.id === 'c1'), 'a conversation with an open chat is listed once');
    });
});
