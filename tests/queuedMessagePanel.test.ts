/**
 * The queue inside a real React panel. Each case is about WHEN React runs the
 * queue's effect.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { asked, busy, chat, chatStore, conversation, inbox, live, queued, queueOf, resetPanel, send, sleep, until, withPanel } from './helpers/chatPanel';

describe('the queue in the panel on screen', () => {
    beforeEach(resetPanel);

    it('sends a message queued behind a /plan as an ordinary message', async () => {
        const sid = chat('cA');
        await withPanel([conversation('cA')], 'cA', async () => {
            live.answering = q => { if (q === 'ASK-one') inbox.enqueueComposerInbox('ASK-two', 'queue', sid); };
            await send('/plan ASK-one');
            await until(() => asked.length >= 2 && !busy(sid));
            assert.deepEqual(asked.map(a => [a.question, a.raw.includes('[PLAN MODE')]), [['ASK-one', true], ['ASK-two', false]]);
        });
    });

    it('sends with the history of its own chat when the trader comes back to it', async () => {
        const sid = chat('cA'); chat('cB');
        await withPanel([conversation('cA', ['FULLQUESTION', 'FULLVERDICT']), conversation('cB', ['OTHERCHAT'])], 'cB', async () => {
            inbox.enqueueComposerInbox('ASK-two', 'queue', sid); queued.releaseQueued(sid);
            await sleep(100);
            assert.equal(asked.length, 0, 'not from the other chat');
            chatStore.setActiveId(sid);
            await until(() => asked.length >= 1 && !busy(sid));
            assert.deepEqual(asked.map(a => [a.question, a.raw.includes('FULLVERDICT'), a.raw.includes('OTHERCHAT')]), [['ASK-two', true, false]]);
        });
    });

    it('puts a message back when Stop lands before it was asked', async () => {
        const sid = chat('cA');
        await withPanel([conversation('cA')], 'cA', async () => {
            inbox.enqueueComposerInbox('ASK-two', 'queue', sid); inbox.enqueueComposerInbox('ASK-three', 'queue', sid);
            queued.releaseQueued(sid);
            for (let i = 0; i < 2000 && !busy(sid); i += 1) await new Promise(r => setImmediate(r));
            chatStore.abortActive();
            await until(() => !busy(sid));
            assert.deepEqual([asked.length, queueOf(sid)], [0, ['ASK-two', 'ASK-three']], 'in its old place, and nothing else goes out');
        });
    });

    it('keeps what was queued during a stopped run this chat did not start', async () => {
        const sid = chat('cA');
        await withPanel([conversation('cA')], 'cA', async () => {
            await send('ASK-one');
            await until(() => !busy(sid));
            const replay = new AbortController();
            chatStore.beginConversationRun('cA', replay);
            inbox.enqueueComposerInbox('ASK-two', 'queue', sid);
            await sleep(50);
            chatStore.abortConversationRun('cA'); chatStore.endConversationRunOwned('cA', replay);
            await sleep(400);
            assert.deepEqual([asked.map(a => a.question), queueOf(sid)], [['ASK-one'], ['ASK-two']]);
        });
    });
});
