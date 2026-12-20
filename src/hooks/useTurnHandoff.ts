/**
 * useTurnHandoff — React hook over `utils/turnHandoffCore.ts`.
 * Synchronizes `Working → Footer` turn-end handoff with adaptive drip reveal.
 */

import { useEffect, useRef, useState } from 'react';
import {
    HANDOFF_STALL_MS,
    INITIAL_HANDOFF,
    handoffShowsWorking,
    stepTurnHandoff,
    type HandoffState,
} from '../utils/turnHandoffCore';

const prefersReducedMotion = (): boolean =>
    typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function useTurnHandoff(params: {
    runKey: string;
    streaming: boolean;
    revealedLen: number;
    totalLen: number;
}): boolean {
    const { runKey, streaming, revealedLen, totalLen } = params;
    const [state, setState] = useState<HandoffState>(INITIAL_HANDOFF);
    const stateRef = useRef(state);
    stateRef.current = state;

    useEffect(() => {
        const nowMs = Date.now();
        const next = stepTurnHandoff(stateRef.current, {
            runKey,
            streaming,
            revealedLen,
            totalLen,
            reducedMotion: prefersReducedMotion(),
            nowMs,
        });
        if (next !== stateRef.current) {
            stateRef.current = next;
            setState(next);
        }
        if (next.kind === 'settling') {
            const wait = Math.max(16, Math.min(HANDOFF_STALL_MS, next.deadlineMs - nowMs));
            const timer = window.setTimeout(() => {
                const after = stepTurnHandoff(stateRef.current, {
                    runKey,
                    streaming: false,
                    revealedLen,
                    totalLen,
                    reducedMotion: prefersReducedMotion(),
                    nowMs: Date.now(),
                });
                stateRef.current = after;
                setState(after);
            }, wait);
            return () => window.clearTimeout(timer);
        }
        return undefined;
    }, [runKey, streaming, revealedLen, totalLen]);

    return handoffShowsWorking(state);
}
