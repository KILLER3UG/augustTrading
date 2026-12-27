/**
 * Lets a page put its own header into the title bar of the desktop app, so that there is only one bar. In a browser
 * there is no title bar, and `useTitleBarSlot()` gives null; the page then draws the header itself. While it is used,
 * the bar hides its name. To move the window by it, put `data-tauri-drag-region` on empty areas, never on a button.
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
