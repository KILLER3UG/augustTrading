/**
 * A message sent while August is still starting waits for the workspace, and is
 * sent once. (Seen in the running app seconds after a restart, 2026-12-23: the
 * load wiped it, or left it in a conversation the chat then jumped away from.)
 * That both chats really wait is proven in the browser: render-probe holds the
 * load back until its first message is sent.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { holdUntilOpen, workspaceOpened, workspaceOpening } from '../src/services/trade/workspaceOpening';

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

    it('does not wait forever for a load that never ends', async () => {
        workspaceOpening(10);
        assert.equal(await holdUntilOpen('dock', 'early', () => 'sent'), 'sent');
    });
});
