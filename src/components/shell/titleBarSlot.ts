/**
 * The desktop title bar's content slot: ONE element in `TitleBar` that a
 * surface can render its own header row into (through a portal), so the
 * window has one 36px bar instead of a title bar with the surface's header
 * band stacked under it, as in Claude and Codex desktop.
 *
 * The slot exists only in the desktop shell (`TitleBar` returns null in a
 * browser), so `useTitleBarSlot()` returning null is the signal to render the
 * row in place. `TitleBar` registers the element with a callback ref; a
 * surface claims the slot while its row is there, and `useTitleBarSlotClaimed`
 * lets the bar drop its brand text so the row gets the room.
 *
 * Drag rule (Tauri 2): a mousedown starts a window drag only when its TARGET
 * element carries `data-tauri-drag-region`. A row rendered here puts that
 * attribute on its own empty containers and never on a control, so gaps drag
 * the window and every button stays a button.
 */
import { useEffect, useSyncExternalStore } from 'react';

type Listener = () => void;

let slotEl: HTMLElement | null = null;
let claims = 0;
const listeners = new Set<Listener>();

const emit = (): void => { listeners.forEach(l => l()); };
const subscribe = (l: Listener): (() => void) => {
    listeners.add(l);
    return () => { listeners.delete(l); };
};

/** `TitleBar`'s callback ref for the slot element. */
export const registerTitleBarSlot = (el: HTMLElement | null): void => {
    if (slotEl === el) return;
    slotEl = el;
    emit();
};

/** The slot element, or null outside the desktop shell. */
export const useTitleBarSlot = (): HTMLElement | null =>
    useSyncExternalStore(subscribe, () => slotEl, () => null);

/** Whether a surface is rendering into the slot right now. */
export const useTitleBarSlotClaimed = (): boolean =>
    useSyncExternalStore(subscribe, () => claims > 0, () => false);

/** Claim the slot while `active` (a surface rendering its row into it). */
export const useClaimTitleBarSlot = (active: boolean): void => {
    useEffect(() => {
        if (!active) return undefined;
        claims += 1;
        emit();
        return () => {
            claims -= 1;
            emit();
        };
    }, [active]);
};
