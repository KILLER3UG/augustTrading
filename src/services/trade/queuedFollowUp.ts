/**
 * Messages the trader writes while August is answering. They wait, can be changed or removed, and go one by one when
 * the answer has ended well. After a stop or an error they stay.
 */
import { slashTemplateOf } from '../../utils/composerRefs';
import { createEmitter } from '../../utils/emitter';
import * as chatStore from './chatStore';
import * as composerInbox from './composerInboxStore';
import { holdUntilOpen } from './workspaceOpening';

const released = new Set<string>();
const sending = new Set<string>();
const changes = createEmitter();
let version = 0;
const changed = (): void => { version += 1; changes.emit(); };

export const subscribeQueued = changes.subscribe;
export const getQueuedVersion = (): number => version;

export const holdQueued = (sid: string): void => { released.delete(sid); };
export const releaseQueued = (sid: string): void => { released.add(sid); changed(); };

/**
 * A message sent while the app loads (null afterwards). If its chat is no longer open, it waits there. Images can't
 * wait and must be added again.
 */
export const holdDockSend = (text: string, attachments: readonly { id: string }[], send: () => Promise<void> | undefined): Promise<void | undefined> | null =>
    holdUntilOpen<void | undefined>('dock', [text, ...attachments.map(a => a.id)].join('|'), send, {
        where: () => chatStore.getSnapshot().activeId,
        moves: slashTemplateOf(text) === 'handoff',
        keep: (home) => {
            const { sessions, activeId } = chatStore.getSnapshot();
            if (!sessions.some(s => s.id === home)) { composerInbox.recordComposerSendFailure(text, 'Its chat was deleted', activeId); return; }
            if (attachments.length > 0) { composerInbox.recordComposerSendFailure(text, 'Attach the file again and resend', home); return; }
            composerInbox.enqueueComposerInbox(text, 'queue', home);
            releaseQueued(home);
        },
    });

/** Sends the next one, if it can go now. `send` calls `onUnsent` when it didn't go after all. */
export const sendReleased = (sid: string, send: (text: string, onUnsent: () => void) => Promise<void>): void => {
    if (!released.has(sid) || sending.has(sid)) return;
    const { sessions, activeId, running, conversationRunning, planMode } = chatStore.getSnapshot();
    const chat = sessions.find(s => s.id === sid);
    if (!chat || activeId !== sid || running[sid] || (chat.conversationId && conversationRunning[chat.conversationId])) return;
    // A `/plan` turn is still being put away: its read-only rule is its own.
    if (planMode[sid]) return;
    const next = composerInbox.takeFollowUp(sid) ?? composerInbox.takeSteering(sid);
    // An empty queue spends the release: what is queued during a later run
    // waits for the end of that run.
    if (!next) { holdQueued(sid); return; }
    sending.add(sid);
    void (async () => {
        try {
            await send(next, () => { holdQueued(sid); composerInbox.putBackComposerInbox(next, sid); });
        } catch (err) {
            composerInbox.recordComposerSendFailure(next, err instanceof Error ? err.message : 'Send failed', sid);
        } finally {
            sending.delete(sid);
            // A command (`/doctor`) starts no run, so nothing else would call
            // for the message behind it.
            changed();
        }
    })();
};
