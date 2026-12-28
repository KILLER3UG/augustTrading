/** Makes a "Rewind to here" final when the next message is sent, and takes it back if that message never went out. */

import { savedIdsOf } from '../../../utils/agentThreads';
import * as chatStore from '../chatStore';
import type { LiveEntry, LiveSession } from '../chatStore';
import { commitTurnRevert, splitAtRevert, stageTurnRevert } from '../turnRevertStore';
import { removeRows } from './chatRows';
import type { ChatTurnRunnerDeps } from './runnerDeps';

interface FinishedRewind {
    /** The conversation up to the rewound message. */
    kept: LiveEntry[];
    /** Brings the rows back, marks the rewind as not final again and puts the words back into the composer. */
    undo: () => void;
}

/**
 * Removes the rewound rows from this chat and hides them in its conversation. Call it only when nothing can refuse the
 * message any more, and before the history is built. Null means that there was no rewind.
 */
export const finishRewind = (
    deps: ChatTurnRunnerDeps, chat: LiveSession, conversation: LiveEntry[], conversationId: string | undefined, raw: string,
): FinishedRewind | null => {
    const staged = commitTurnRevert(chat.id);
    if (!staged) return null;

    const { kept, rewound } = splitAtRevert(conversation, staged.entryId);
    const ids = new Set(rewound.map(entry => entry.id));
    const removed = chat.entries.filter(entry => ids.has(entry.id));
    let showAgain: (() => void) | undefined;
    if (ids.size > 0) {
        removeRows(chat.id, ids);
        // A bot's chat shows the open conversation, any other chat its own. A panel may have none.
        const home = chat.botId ? deps.activeConversationId : conversationId;
        if (home && deps.onParkConversationRows) {
            const savedIds = chat.botId ? savedIdsOf(deps.botThreadRows ?? [], kept, rewound) : [];
            showAgain = deps.onParkConversationRows(home, [...new Set([...ids, ...savedIds])]);
        }
    }

    return {
        kept,
        undo: () => {
            if (removed.length > 0) {
                chatStore.mutate(chat.id, now => {
                    const present = new Set(now.entries.map(entry => entry.id));
                    return { ...now, entries: [...now.entries, ...removed.filter(entry => !present.has(entry.id))] };
                });
            }
            showAgain?.();
            stageTurnRevert(chat.id, staged.entryId, staged.promptText);
            deps.setDraft(raw);
        },
    };
};
