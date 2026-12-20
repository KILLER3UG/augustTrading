/**
 * turnHandoffCore — synchronized `Working → Footer` turn-end handoff machine
 * ported from OpenCode's `session-view/src/working/handoff.rs`.
 *
 * Holds the live working indicator until the adaptive drip reveal finishes
 * draining (with a 280ms stall watchdog), then releases the settled footer
 * (`Copy / Pin / Retry`) in one clean beat so nothing flashes or vanishes early.
 */

export const HANDOFF_STALL_MS = 280;

export type HandoffState =
    | { readonly kind: 'idle' }
    | { readonly kind: 'active'; readonly runKey: string }
    | { readonly kind: 'settling'; readonly runKey: string; readonly deadlineMs: number; readonly lastRevealedLen: number }
    | { readonly kind: 'settled'; readonly runKey: string };

export const INITIAL_HANDOFF: HandoffState = Object.freeze({ kind: 'idle' });

export interface HandoffInput {
    readonly runKey: string;
    readonly streaming: boolean;
    readonly revealedLen: number;
    readonly totalLen: number;
    readonly reducedMotion: boolean;
    readonly nowMs: number;
}

export function stepTurnHandoff(state: HandoffState, input: HandoffInput): HandoffState {
    if (!input.runKey) return INITIAL_HANDOFF;
    const draining = input.revealedLen < input.totalLen;

    if (input.streaming) {
        if (state.kind === 'active' && state.runKey === input.runKey) return state;
        return { kind: 'active', runKey: input.runKey };
    }

    if (input.reducedMotion || !draining) {
        if (state.kind === 'settled' && state.runKey === input.runKey) return state;
        return { kind: 'settled', runKey: input.runKey };
    }

    // Stream ended while adaptive drip is still releasing buffered words.
    if (state.kind === 'settling' && state.runKey === input.runKey) {
        if (input.nowMs >= state.deadlineMs) {
            return { kind: 'settled', runKey: input.runKey };
        }
        if (input.revealedLen > state.lastRevealedLen) {
            return {
                kind: 'settling',
                runKey: input.runKey,
                deadlineMs: input.nowMs + HANDOFF_STALL_MS,
                lastRevealedLen: input.revealedLen,
            };
        }
        return state;
    }

    if (state.kind === 'active' && state.runKey === input.runKey) {
        return {
            kind: 'settling',
            runKey: input.runKey,
            deadlineMs: input.nowMs + HANDOFF_STALL_MS,
            lastRevealedLen: input.revealedLen,
        };
    }

    return { kind: 'settled', runKey: input.runKey };
}

/** True while the turn should still display live status instead of settled footer chips. */
export function handoffShowsWorking(state: HandoffState): boolean {
    return state.kind === 'active' || state.kind === 'settling';
}
