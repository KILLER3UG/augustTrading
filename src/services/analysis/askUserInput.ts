/**
 * Lets a model ask the trader and wait. The questions show in the chat, and the turn goes on with the answer. It ends
 * in one of three ways:
 * - answered
 * - cancelled, also when the turn stops or a newer question comes
 * - timeout: nobody answered, and the model must say what it assumes instead
 * Kept in memory only, because after a reload the turn is gone.
 */

import { createEmitter } from '../../utils/emitter';

export interface AskOption {
    id: string;
    label: string;
}

export interface AskQuestion {
    id: string;
    question: string;
    options: AskOption[];
    /** Also accept free text for this question (the option list is a shortcut,
     *  not a constraint). */
    allowText?: boolean;
}

export interface AskRequest {
    id: string;
    questions: AskQuestion[];
    createdAt: number;
    /** Human label of the seat that asked, for the card's header. */
    asker: string;
}

export type AskOutcome =
    | { kind: 'answered'; answers: Record<string, string> }
    | { kind: 'cancelled'; reason: string }
    | { kind: 'timeout' }
    | { kind: 'superseded' };

/** Under the five minutes after which the connection would end. */
export const ASK_USER_TIMEOUT_MS = 4 * 60_000;

interface Pending extends AskRequest {
    finish: (outcome: AskOutcome) => void;
    timer: ReturnType<typeof setTimeout>;
    onAbort?: () => void;
    signal?: AbortSignal;
}

const pending = new Map<string, Pending>();
/** The question list changed. Live iteration: a subscriber added during notify is visited. */
const inputChanges = createEmitter({ snapshot: false });
let sequence = 0;

/** The questions waiting for an answer, oldest first. */
export const listPendingInput = (): AskRequest[] => [...pending.values()]
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(({ id, questions, createdAt, asker }) => ({ id, questions, createdAt, asker }));

export const subscribeUserInput = inputChanges.subscribe;

const settle = (id: string, outcome: AskOutcome): void => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
    inputChanges.emit();
    p.finish(outcome);
};

/** Park the turn until the trader answers, the turn stops, or the window closes. */
export const requestUserInput = (
    questions: AskQuestion[],
    opts: { asker?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AskOutcome> => {
    // Only one question at a time. A new one ends the old one, and its result says so.
    for (const id of [...pending.keys()]) settle(id, { kind: 'superseded' });
    if (opts.signal?.aborted) return Promise.resolve({ kind: 'cancelled', reason: 'the turn was stopped before the question was shown' });

    sequence += 1;
    const id = `ask-${sequence.toString(36)}-${Date.now().toString(36)}`;
    return new Promise<AskOutcome>(resolve => {
        const finish = (outcome: AskOutcome): void => resolve(outcome);
        const p: Pending = {
            id,
            questions,
            createdAt: Date.now(),
            asker: opts.asker || 'the desk',
            finish,
            timer: setTimeout(() => settle(id, { kind: 'timeout' }), opts.timeoutMs ?? ASK_USER_TIMEOUT_MS),
            signal: opts.signal,
        };
        if (opts.signal) {
            p.onAbort = () => settle(id, { kind: 'cancelled', reason: 'the turn was stopped while the question was open' });
            opts.signal.addEventListener('abort', p.onAbort, { once: true });
        }
        pending.set(id, p);
        inputChanges.emit();
    });
};

/** The trader's answer. Ignored when the turn that asked is gone. */
export const answerUserInput = (id: string, answers: Record<string, string>): boolean => {
    if (!pending.has(id)) return false;
    settle(id, { kind: 'answered', answers });
    return true;
};

export const cancelUserInput = (id: string, reason = 'the trader dismissed the question'): boolean => {
    if (!pending.has(id)) return false;
    settle(id, { kind: 'cancelled', reason });
    return true;
};

/** Diagnostics/tests. */
export const pendingInputCount = (): number => pending.size;
