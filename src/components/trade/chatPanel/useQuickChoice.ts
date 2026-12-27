import { useEffect, useMemo, useState } from 'react';
import {
    answerUserInput,
    cancelUserInput,
    listPendingInput,
    subscribeUserInput,
    type AskRequest,
} from '../../../services/analysis/askUserInput';

/** A one-question `ask_user_input`, shown as buttons above the message box. */
export const useQuickChoice = () => {
    const [pendingAsks, setPendingAsks] = useState<AskRequest[]>(() => listPendingInput());
    useEffect(() => subscribeUserInput(() => setPendingAsks(listPendingInput())), []);
    return useMemo(() => {
        const req = pendingAsks[0];
        if (!req || req.questions.length !== 1) return null;
        const q = req.questions[0];
        if (!q || q.options.length === 0) return null;
        return {
            prompt: q.question,
            options: q.options.map(o => ({ id: o.id, label: o.label })),
            onSelect: (opt: { id: string; label: string }) => {
                answerUserInput(req.id, { [q.id]: opt.label });
            },
            onDismiss: () => {
                cancelUserInput(req.id);
            },
        };
    }, [pendingAsks]);
};
