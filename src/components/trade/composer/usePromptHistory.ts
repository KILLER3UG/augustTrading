import { useState } from 'react';
import type React from 'react';
import {
    getPromptHistory, IDLE_HISTORY_CURSOR, recordPromptHistory, stepPromptHistory, type PromptHistoryCursor,
} from '../../../services/trade/promptHistoryStore';

/** Up and Down walk through earlier messages, as in a shell. The unsent text comes back at the end. */
export const usePromptHistory = (draft: string, setDraft: (text: string) => void) => {
    const [cursor, setCursor] = useState<PromptHistoryCursor>(IDLE_HISTORY_CURSOR);

    /** True when the key was used. Up works only with the caret at the start, Down only at the end, so both still move
     *  between lines. */
    const handleKey = (ev: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
        if (ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) return false;
        const { selectionStart, selectionEnd } = ev.currentTarget;
        const caretAt = (at: number): boolean => selectionStart === at && selectionEnd === at;
        const up = ev.key === 'ArrowUp' && caretAt(0);
        const down = ev.key === 'ArrowDown' && cursor.index !== -1 && caretAt(draft.length);
        if (!up && !down) return false;
        const stepped = stepPromptHistory(up ? 'up' : 'down', cursor, draft, getPromptHistory());
        if (!stepped) return false;
        ev.preventDefault();
        setCursor(stepped.cursor);
        setDraft(stepped.text);
        return true;
    };

    return {
        handleKey,
        record: (text: string): void => {
            recordPromptHistory(text);
            setCursor(IDLE_HISTORY_CURSOR);
        },
        /** The trader typed, so the next Up starts again from the newest message. */
        reset: (): void => {
            if (cursor.index !== -1) setCursor(IDLE_HISTORY_CURSOR);
        },
    };
};
