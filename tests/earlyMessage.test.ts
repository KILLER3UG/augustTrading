/**
 * A message sent while August is still starting waits for the workspace, and is
 * sent once. (Seen in the running app seconds after a restart, 2026-12-23: the
 * load wiped it, or left it in a conversation the chat then jumped away from.)
 * That both chats really wait is proven in the browser: render-probe holds the
 * load back until its first message is sent.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';
import { isLocalSlash } from '../src/utils/composerRefs';
import { holdUntilOpen, workspaceOpened, workspaceOpening } from '../src/services/trade/workspaceOpening';

installStorageShim();
installWindowShim({ timers: true });
installDocumentShim();

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('sending before the workspace is open', () => {
    it('waits for the load, and pressing Enter twice sends once', async () => {
        const sent: string[] = [];
        const press = (text: string) => holdUntilOpen('dock', text, () => { sent.push(text); return text; });
        workspaceOpening();
        const waiting = [press('early'), press('early')];
        await pause(5);
        assert.deepEqual(sent, []);
        workspaceOpened();
        assert.deepEqual(await Promise.all(waiting), ['early', 'early']);
        assert.deepEqual(sent, ['early']);
        assert.equal(press('early'), null, 'an open workspace never holds a send');
    });

    it('sends a second message only after the first was answered, even if that failed', async () => {
        const log: string[] = [];
        workspaceOpening();
        const first = holdUntilOpen('dock', 'one', async () => { log.push('one'); await pause(10); log.push('one ended'); throw new Error('no answer'); });
        const second = holdUntilOpen('dock', 'two', () => { log.push('two'); });
        const elsewhere = holdUntilOpen('chat', 'one', () => { log.push('other chat'); });
        workspaceOpened();
        await assert.rejects(first as Promise<unknown>, /no answer/);
        await Promise.all([second, elsewhere]);
        assert.deepEqual(log, ['one', 'other chat', 'one ended', 'two']);
    });

    it('a later message goes to the queue of the chat it was written in when the trader opens another', async () => {
        const chatStore = await import('../src/services/trade/chatStore');
        const inbox = await import('../src/services/trade/composerInboxStore');
        const { holdDockSend } = await import('../src/services/trade/queuedFollowUp');
        const home = chatStore.addSession({ kind: 'solo' });
        const log: string[] = [];
        workspaceOpening();
        const waiting = [
            holdDockSend('one', [], async () => { log.push('one'); chatStore.addSession({ kind: 'solo' }); }),
            holdDockSend('two', [], async () => { log.push('two'); }),
            holdDockSend('look', [{ id: 'picture' }], async () => { log.push('look'); }),
        ];
        workspaceOpened();
        await Promise.all(waiting);
        assert.deepEqual(log, ['one'], 'nothing lands in the other chat');
        assert.deepEqual(inbox.getComposerInbox(home).items.map(i => i.text), ['two']);
        assert.deepEqual(inbox.getComposerInbox(home).failedOutbox.map(f => f.text), ['look'], 'its picture cannot wait in a queue');
        chatStore.setActiveId(home);

        workspaceOpening();
        const after = [
            holdDockSend('/handoff', [], async () => { chatStore.addSession({ kind: 'solo' }); }),
            holdDockSend('in the new chat', [], async () => { log.push('in the new chat'); chatStore.removeSession(chatStore.getSnapshot().activeId); }),
            holdDockSend('no chat left', [], async () => { log.push('no chat left'); }),
        ];
        workspaceOpened();
        await Promise.all(after);
        assert.deepEqual(log, ['one', 'in the new chat']);
        assert.deepEqual(inbox.getComposerInbox(chatStore.getSnapshot().activeId).failedOutbox.map(f => f.text).includes('no chat left'), true, 'said on the chat on screen');
    });

    it('a command August answers itself leaves the attached picture alone', () => {
        assert.deepEqual(['/context', ' /Doctor ', '/plan long?', '/brief', 'hello'].map(isLocalSlash), [true, true, false, false, false]);
    });

    it('does not wait forever for a load that never ends', async () => {
        workspaceOpening(10);
        assert.equal(await holdUntilOpen('dock', 'early', () => 'sent'), 'sent');
    });
});
