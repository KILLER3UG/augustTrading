/**
 * A bot's chat shows each question and answer once, in order, and the bot reads
 * them once. (Seen in the running app, 2026-12-23: the panel's copy and the
 * conversation's copy had different ids, so both were shown.)
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { asked, busy, chatStore, conversation, live, provider, resetPanel, send, until, withPanel } from './helpers/chatPanel';
import type { AgentBot } from '../src/services/agents/agentRoster';
import type { Message } from '../src/types';

const { entriesForSession } = await import('../src/services/trade/chatSessions');
const rex = { id: 'rex', name: 'Rex', providerId: provider.id, modelId: 'm1', customPrompt: 'REX', avatar: { kind: 'auto' }, createdAt: '2026-12-23T00:00:00.000Z' } as unknown as AgentBot;
type Rows = Parameters<typeof entriesForSession>[0];
const local = (id: string, role: 'user' | 'ai', text: string, at: number): Rows[number] => ({ id, role, text, tools: [], at });
const saved = (id: string, role: 'user' | 'assistant', text: string, at: number): Message => ({ id, role, text, createdAt: new Date(at).toISOString() } as unknown as Message);
const shown = (rows: Rows): string[] => rows.map(r => r.text);

describe('a bot chat', () => {
    beforeEach(resetPanel);

    it('shows and sends each question and answer once', async () => {
        const sid = chatStore.addSession({ kind: 'solo', botId: 'rex', symbol: 'BTCUSDT', interval: '1h' });
        await withPanel([conversation('cA')], 'cA', async () => {
            await send('ASK-one'); await until(() => !busy(sid));
            assert.deepEqual(live.rows, ['user ASK-one', 'ai RE ASK-one']);
            await send('ASK-two'); await until(() => !busy(sid));
            assert.deepEqual(live.rows, ['user ASK-one', 'ai RE ASK-one', 'user ASK-two', 'ai RE ASK-two']);
            assert.equal(asked.at(-1)!.raw.split('RE ASK-one').length - 1, 1, 'the bot reads its first answer once');
            const kept = live.saved.find(c => c.id === 'cA')!.messages;
            assert.deepEqual(kept.map(m => [m.text, m.botId ?? null]), [['ASK-one', null], ['RE ASK-one', 'rex'], ['ASK-two', null], ['RE ASK-two', 'rex']], 'the conversation has it once, as the bot\'s');
        }, [rex]);
    });

    it('shows chats saved before the fix once too', () => {
        const rows = entriesForSession(
            [local('u1', 'user', 'BTC?', 10), local('a1', 'ai', 'Up', 11), local('u2', 'user', 'BTC?', 20), local('a2', 'ai', 'Down', 21)],
            [saved('m0', 'user', 'typed elsewhere', 1), saved('dbu-1', 'user', 'BTC?', 12), saved('dba-1', 'assistant', 'Up', 15), saved('dbu-2', 'user', 'BTC?', 22), saved('dba-2', 'assistant', 'Down', 25)],
        );
        assert.deepEqual(shown(rows), ['typed elsewhere', 'BTC?', 'Up', 'BTC?', 'Down']);
        assert.deepEqual(rows.map(r => r.id), ['m0', 'u1', 'a1', 'u2', 'a2']);
    });

    it('keeps a stopped answer under its own question', () => {
        const rows = entriesForSession(
            [local('u1', 'user', 'one', 10), local('a1', 'ai', '(stopped)', 10), local('u2', 'user', 'two', 20), local('a2', 'ai', 'answer two', 20)],
            [saved('u1', 'user', 'one', 10), saved('u2', 'user', 'two', 20), saved('a2', 'assistant', 'answer two', 20)],
        );
        assert.deepEqual(shown(rows), ['one', '(stopped)', 'two', 'answer two']);
    });

    it('still puts a new local row after later messages from the other surface', () => {
        const rows = entriesForSession(
            [local('u1', 'user', 'one', 10), local('n1', 'ai', 'price alert', 50)],
            [saved('u1', 'user', 'one', 10), saved('m2', 'user', 'typed elsewhere', 30)],
        );
        assert.deepEqual(shown(rows), ['one', 'typed elsewhere', 'price alert']);
    });
});
