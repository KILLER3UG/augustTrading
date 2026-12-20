/**
 * autoScrollMachine — explicit 5-state auto-scroll controller ported from
 * OpenCode's `packages/ui/src/hooks/auto-scroll-machine.ts`.
 *
 * Guarantees:
 *  - Programmatic `scrollTop` writes (`flight`) never falsely trip "user scrolled away".
 *  - `settling` (300ms tail after streaming ends) keeps pinned while final blocks settle.
 *  - Selecting text while `following` or `settling` immediately pauses auto-scroll
 *    so text never rips out from under the trader's cursor.
 *  - Dynamic `overflow-anchor`: `'auto'` while paused, `'none'` while following.
 */

export const AUTO_SCROLL_SETTLE_MS = 300;
export const AUTO_SCROLL_END_EPSILON = 1.5;

export type OverflowAnchorMode = 'none' | 'auto' | 'dynamic';

export type AutoScrollState =
    | { readonly status: 'idle' | 'following'; readonly detached: boolean; readonly flight: number | undefined }
    | { readonly status: 'settling'; readonly attempt: number; readonly detached: boolean; readonly flight: number | undefined }
    | { readonly status: 'paused'; readonly working: boolean; readonly detached: boolean }
    | { readonly status: 'disposed' };

export type AutoScrollEvent =
    | { readonly type: 'working.changed'; readonly working: boolean; readonly attempt: number }
    | { readonly type: 'settle.elapsed'; readonly attempt: number }
    | { readonly type: 'scroller.changed'; readonly overflow: boolean }
    | { readonly type: 'scroller.detached' }
    | { readonly type: 'scroller.reattached'; readonly overflow: boolean }
    | { readonly type: 'resize'; readonly overflow: boolean }
    | {
        readonly type: 'scroll';
        readonly overflow: boolean;
        readonly scrollTop: number;
        readonly maxScroll: number;
        readonly threshold: number;
    }
    | { readonly type: 'pause'; readonly overflow: boolean }
    | { readonly type: 'scroll.bottom'; readonly force: boolean }
    | { readonly type: 'flight.started'; readonly top: number }
    | { readonly type: 'disposed' };

export type AutoScrollEffect =
    | { readonly type: 'pin.bottom' }
    | { readonly type: 'notify.interacted' }
    | { readonly type: 'settle.start'; readonly attempt: number }
    | { readonly type: 'settle.stop' };

export interface AutoScrollTransition {
    readonly state: AutoScrollState;
    readonly effects: readonly AutoScrollEffect[];
}

export const IDLE_SCROLL: AutoScrollState = Object.freeze({ status: 'idle', detached: false, flight: undefined });
export const FOLLOWING_SCROLL: AutoScrollState = Object.freeze({ status: 'following', detached: false, flight: undefined });
export const PAUSED_IDLE_SCROLL: AutoScrollState = Object.freeze({ status: 'paused', working: false, detached: false });
export const PAUSED_WORKING_SCROLL: AutoScrollState = Object.freeze({ status: 'paused', working: true, detached: false });
export const DISPOSED_SCROLL: AutoScrollState = Object.freeze({ status: 'disposed' });

const NONE: readonly AutoScrollEffect[] = Object.freeze([]);
const PIN: readonly AutoScrollEffect[] = Object.freeze([{ type: 'pin.bottom' }]);
const NOTIFY: AutoScrollEffect = Object.freeze({ type: 'notify.interacted' });
const SETTLE_STOP: AutoScrollEffect = Object.freeze({ type: 'settle.stop' });

const to = (state: AutoScrollState, effects: readonly AutoScrollEffect[]): AutoScrollTransition => ({ state, effects });

const atBottom = (event: Extract<AutoScrollEvent, { type: 'scroll' }>): boolean =>
    !event.overflow || event.maxScroll - event.scrollTop <= Math.max(event.threshold, AUTO_SCROLL_END_EPSILON);

const paused = (working: boolean, detached: boolean): AutoScrollState =>
    !detached ? (working ? PAUSED_WORKING_SCROLL : PAUSED_IDLE_SCROLL) : { status: 'paused', working, detached };

const resumed = (working: boolean, detached: boolean): AutoScrollState =>
    !detached ? (working ? FOLLOWING_SCROLL : IDLE_SCROLL) : { status: working ? 'following' : 'idle', detached, flight: undefined };

export function createAutoScrollState(working: boolean): AutoScrollState {
    return working ? FOLLOWING_SCROLL : IDLE_SCROLL;
}

export function selectUserScrolled(state: AutoScrollState): boolean {
    return state.status === 'paused';
}

export function selectOverflowAnchor(state: AutoScrollState, mode: OverflowAnchorMode = 'dynamic'): 'auto' | 'none' {
    if (mode !== 'dynamic') return mode;
    return state.status === 'paused' ? 'auto' : 'none';
}

/** Selecting text pauses auto-scroll while content is still moving underneath. */
export function selectPausesOnSelection(state: AutoScrollState): boolean {
    return state.status === 'following' || state.status === 'settling';
}

export function transitionAutoScroll(state: AutoScrollState, event: AutoScrollEvent): AutoScrollTransition {
    if (state.status === 'disposed') return to(state, NONE);
    if (event.type === 'disposed') return to(DISPOSED_SCROLL, state.status === 'settling' ? [SETTLE_STOP] : NONE);

    if (state.status === 'paused') {
        switch (event.type) {
            case 'working.changed':
                return to(event.working === state.working ? state : paused(event.working, state.detached), NONE);
            case 'scroller.changed':
                return to(paused(state.working, false), NONE);
            case 'scroller.detached':
                return to(state.detached ? state : paused(state.working, true), NONE);
            case 'scroller.reattached':
                if (!state.detached) return to(state, NONE);
                return to(event.overflow ? paused(state.working, false) : resumed(state.working, false), NONE);
            case 'resize':
            case 'pause':
                if (state.detached || event.overflow) return to(state, NONE);
                return to(resumed(state.working, false), NONE);
            case 'scroll':
                if (state.detached || !atBottom(event)) return to(state, NONE);
                return to(resumed(state.working, false), NONE);
            case 'scroll.bottom':
                if (!event.force) return to(state, NONE);
                return to(resumed(state.working, state.detached), state.detached ? NONE : PIN);
            case 'settle.elapsed':
            case 'flight.started':
                return to(state, NONE);
        }
    }

    const working = state.status === 'following';
    switch (event.type) {
        case 'working.changed':
            if (event.working) {
                const next = resumed(true, state.detached);
                return to(next, state.status === 'settling'
                    ? (state.detached ? [SETTLE_STOP] : [SETTLE_STOP, ...PIN])
                    : (state.detached ? NONE : PIN));
            }
            if (state.status === 'following') {
                return to(
                    { status: 'settling', attempt: event.attempt, detached: state.detached, flight: state.flight },
                    [{ type: 'settle.start', attempt: event.attempt }],
                );
            }
            return to(state, NONE);
        case 'settle.elapsed':
            if (state.status !== 'settling' || state.attempt !== event.attempt) return to(state, NONE);
            return to(resumed(false, state.detached), NONE);
        case 'scroller.changed':
            return to({ ...state, detached: false, flight: undefined }, event.overflow ? PIN : NONE);
        case 'scroller.detached':
            return to(state.detached ? state : { ...state, detached: true, flight: undefined }, NONE);
        case 'scroller.reattached':
            if (!state.detached) return to(state, NONE);
            return to({ ...state, detached: false, flight: undefined }, event.overflow ? PIN : NONE);
        case 'resize':
            return to(state, !state.detached && event.overflow ? PIN : NONE);
        case 'flight.started':
            return to({ ...state, flight: event.top }, NONE);
        case 'scroll': {
            if (state.detached) return to(state, NONE);
            if (state.flight !== undefined && Math.abs(event.scrollTop - state.flight) <= AUTO_SCROLL_END_EPSILON) {
                return to({ ...state, flight: undefined }, NONE);
            }
            if (!atBottom(event)) {
                return to(
                    paused(working, false),
                    state.status === 'settling' ? [SETTLE_STOP, NOTIFY] : [NOTIFY],
                );
            }
            return to(state.flight !== undefined ? { ...state, flight: undefined } : state, NONE);
        }
        case 'pause':
            if (state.detached || !event.overflow) return to(state, NONE);
            return to(
                paused(working, false),
                state.status === 'settling' ? [SETTLE_STOP, NOTIFY] : [NOTIFY],
            );
        case 'scroll.bottom':
            return to(state, state.detached ? NONE : PIN);
    }
}
