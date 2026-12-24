/**
 * queuedFollowUp — when what the trader queued while August answered may go.
 *
 * A run that ends normally RELEASES its chat's queue; a new run, a Stop or a
 * failure HOLDS it. The panel on screen sends what is released, one message at
 * a time, through its own current send (`useQueuedFollowUp`). Until then a
 * message stays in the queue, where the trader can see, edit or remove it.
 */
import { createEmitter } from '../../utils/emitter';
import * as chatStore from './chatStore';
import * as composerInbox from './composerInboxStore';

const released = new Set<string>();
const sending = new Set<string>();
const changes = createEmitter();
let version = 0;
const changed = (): void => { version += 1; changes.emit(); };

export const subscribeQueued = changes.subscribe;
export const getQueuedVersion = (): number => version;

export const holdQueued = (sid: string): void => { released.delete(sid); };
export const releaseQueued = (sid: string): void => { released.add(sid); changed(); };

/** Send the next released message of the chat on screen, if it can go now.
 *  `send` calls `onUnsent` when the message was not asked after all. */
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
