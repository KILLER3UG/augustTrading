/**
 * steadyStatusCore — anti-flap dwell/settle state machine for the live
 * activity label, ported from OpenCode's `session-view/src/working/steady.rs`.
 *
 * Fast tool loops can flip the raw status label (`Working → Thinking → Working`)
 * for 10–30ms between rounds. This machine requires a new non-urgent label to
 * stay steady for `STATUS_SETTLE_MS` (180ms) AND holds the current label for
 * at least `STATUS_DWELL_MS` (450ms) before switching, while letting urgent
 * labels (`Retrying`, `Waiting`, `Preparing`) appear immediately.
 */

export const STATUS_SETTLE_MS = 180;
export const STATUS_DWELL_MS = 450;

export type SteadyStatusState =
    | { readonly kind: 'idle' }
    | { readonly kind: 'showing'; readonly shown: string; readonly sinceMs: number }
    | {
        readonly kind: 'settling';
        readonly shown: string;
        readonly sinceMs: number;
        readonly next: string;
        readonly firstSeenMs: number;
    };

export const INITIAL_STEADY_STATUS: SteadyStatusState = Object.freeze({ kind: 'idle' });

const URGENT_STATUS_RE = /\b(retrying|retry|waiting|confirm|approval|preparing|stopping)\b/i;

export const isUrgentStatusLabel = (label: string): boolean => URGENT_STATUS_RE.test(label);

export interface SteadyStatusStep {
    readonly state: SteadyStatusState;
    readonly visible: string | null;
    readonly nextWakeMs: number | null;
}

export function stepSteadyStatus(
    state: SteadyStatusState,
    rawLabel: string | null,
    nowMs: number,
    settleMs = STATUS_SETTLE_MS,
    dwellMs = STATUS_DWELL_MS,
): SteadyStatusStep {
    const clean = (rawLabel ?? '').trim();
    if (!clean) {
        return { state: INITIAL_STEADY_STATUS, visible: null, nextWakeMs: null };
    }

    if (state.kind === 'idle') {
        return {
            state: { kind: 'showing', shown: clean, sinceMs: nowMs },
            visible: clean,
            nextWakeMs: null,
        };
    }

    if (clean === state.shown) {
        const nextState: SteadyStatusState = state.kind === 'showing'
            ? state
            : { kind: 'showing', shown: state.shown, sinceMs: state.sinceMs };
        return { state: nextState, visible: state.shown, nextWakeMs: null };
    }

    // Urgent labels bypass settle and dwell immediately.
    if (isUrgentStatusLabel(clean) || isUrgentStatusLabel(state.shown)) {
        return {
            state: { kind: 'showing', shown: clean, sinceMs: nowMs },
            visible: clean,
            nextWakeMs: null,
        };
    }

    const firstSeenMs = state.kind === 'settling' && state.next === clean ? state.firstSeenMs : nowMs;
    const settleDue = firstSeenMs + settleMs;
    const dwellDue = state.sinceMs + dwellMs;
    const switchAt = Math.max(settleDue, dwellDue);

    if (nowMs >= switchAt) {
        return {
            state: { kind: 'showing', shown: clean, sinceMs: nowMs },
            visible: clean,
            nextWakeMs: null,
        };
    }

    return {
        state: {
            kind: 'settling',
            shown: state.shown,
            sinceMs: state.sinceMs,
            next: clean,
            firstSeenMs,
        },
        visible: state.shown,
        nextWakeMs: Math.max(16, switchAt - nowMs),
    };
}
