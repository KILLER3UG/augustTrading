/**
 * "Save this to the notebook": writes a note and confirms it in the chat, with no
 * analysis run. The model reads the notebook index and decides whether to add a
 * note, extend one, or skip.
 */

import { Message, MessageRole } from '../../types';
import { ProviderConfig } from '../../types/provider';
import { getActiveUsername } from '../../utils/activeUser';
import { writeModelNote } from '../../services/learning/notebook/modelNotes';
import { writeNotebookNoteFromRequest } from '../../services/learning/NotebookWriterService';
import { toolActionStamp } from '../../utils/toolActions';

// Needs a notebook word next to a save word, so "note that…" or "remember to…" in
// a normal question does not match.
const NOTEBOOK_SAVE_PATTERN = /\b(save|store|write|add|log|remember|record|put)\b[^\n]{0,60}\b(notebook|memory|journal|diary|notes?)\b|\b(notebook|memory|journal|diary|notes?)\b[^\n]{0,60}\b(save|store|write|add|log|remember|record|put)\b/i;

export const isNotebookQuickSaveRequest = (input: string): boolean => NOTEBOOK_SAVE_PATTERN.test(input);

interface NotebookQuickSaveDeps {
    /** The Settings → Memory model, or the first ready provider. */
    provider: ProviderConfig | null | undefined;
    setLoadingMessage: (message: string | null) => void;
    messagesRef: { current: Message[] };
    updateMessages: (updater: (prev: Message[]) => Message[], conversationId?: string | null) => void;
    activeConversationId: string | null;
}

/** Resolves once the result, good or bad, is in the chat. */
export const runNotebookQuickSave = async (effectiveInput: string, deps: NotebookQuickSaveDeps): Promise<void> => {
    const { provider, setLoadingMessage, messagesRef, updateMessages, activeConversationId } = deps;
    try {
        setLoadingMessage('Writing to your notebook…');
        const username = getActiveUsername();
        // The latest analysis in this conversation gives the note something concrete.
        let notebookContext = '';
        for (let i = messagesRef.current.length - 1; i >= 0; i--) {
            const a = messagesRef.current[i].analysis;
            if (a) {
                notebookContext = `${a.coinName ?? '?'} ${a.direction ?? '?'} ${a.confidence ?? ''} — ${(a.strategy ?? '').slice(0, 400)}`;
                break;
            }
        }
        const note = provider ? await writeNotebookNoteFromRequest(effectiveInput, notebookContext, provider) : null;
        const notebookMsgId = `notebook-${Date.now()}`;
        if (note) {
            const file = await writeModelNote(note, username);
            updateMessages(prev => [...prev, {
                id: notebookMsgId,
                role: MessageRole.AI,
                text: `📓 **Saved to your Trader Notebook** — \`${note.folder}/${file.name}\` (${note.decision === 'append' ? 'appended a new section to the existing file' : 'new file'}).\n\nThe model will read this on every future analysis. Manage everything in **Settings → Memory**.`,
                createdAt: new Date().toISOString(),
                // The status row under the message.
                toolActions: [{
                    at: toolActionStamp(), speaker: 'Coach', tool: 'notebook_note', ok: true,
                    verb: note.decision === 'append' ? 'appended' : 'created',
                    label: `${note.folder}/${file.name}`, review: 'Settings → Memory',
                }],
            }], activeConversationId);
        } else {
            updateMessages(prev => [...prev, {
                id: notebookMsgId,
                role: MessageRole.AI,
                text: `📓 **Notebook: nothing written** — the model found this already covered (or nothing concrete to save). You can still add it manually in **Settings → Memory**.`,
                createdAt: new Date().toISOString(),
            }], activeConversationId);
        }
    } catch (quickSaveError) {
        console.error('[TraderNotebook] Quick-save failed:', quickSaveError);
        updateMessages(prev => [...prev, {
            id: `notebook-err-${Date.now()}`,
            role: MessageRole.AI,
            text: `📓 **Notebook write failed** — ${(quickSaveError as Error)?.message ?? 'unknown error'}. The diary keeps recording trades automatically; this manual save did not go through.`,
            createdAt: new Date().toISOString(),
        }], activeConversationId);
    } finally {
        setLoadingMessage(null);
    }
};
