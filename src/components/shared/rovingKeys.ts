import type React from 'react';

/**
 * rovingKeys — the keyboard contract a composite role promises, written once.
 *
 * `role="tablist"`, `radiogroup` and `menu` each tell a screen reader "arrow
 * keys move inside me". A container that advertises the role and handles no
 * key strands a keyboard user on its first item (open-items O-67). Journal and
 * the trade-mode switcher carried their own copies of the fix; every other
 * composite now takes this one.
 *
 * - Arrows move between the items (Left/Right, Up/Down, or both), wrapping.
 * - Home / End jump to the first / last item.
 * - `activate` (tabs, radios): landing on an item IS choosing it — the item is
 *   clicked, so its own onClick stays the one place selection happens.
 * - Enter / Space on an item that is not a native button clicks it.
 * - `onEscape` (menus): closes, and the key is contained so it never reaches
 *   the app-level handler that cancels a running analysis.
 *
 * Disabled items (`disabled` or `aria-disabled="true"`) are skipped.
 */

export type RovingRole = 'tab' | 'radio' | 'menuitem' | 'option';

export interface RovingOptions {
    role: RovingRole;
    orientation?: 'horizontal' | 'vertical' | 'both';
    activate?: boolean;
    onEscape?: () => void;
}

const ITEM_SELECTOR: Record<RovingRole, string> = {
    tab: '[role="tab"]',
    radio: '[role="radio"]',
    menuitem: '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]',
    option: '[role="option"]',
};

const PREV: Record<NonNullable<RovingOptions['orientation']>, string[]> = {
    horizontal: ['ArrowLeft'],
    vertical: ['ArrowUp'],
    both: ['ArrowLeft', 'ArrowUp'],
};
const NEXT: Record<NonNullable<RovingOptions['orientation']>, string[]> = {
    horizontal: ['ArrowRight'],
    vertical: ['ArrowDown'],
    both: ['ArrowRight', 'ArrowDown'],
};

const isEnabled = (el: HTMLElement): boolean =>
    !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true';

/** The items a container owns, in DOM order, enabled only. */
export const rovingItems = (container: HTMLElement, role: RovingRole): HTMLElement[] =>
    Array.from(container.querySelectorAll<HTMLElement>(ITEM_SELECTOR[role])).filter(isEnabled);

/** The index the next key moves to, or null when the key is not ours. Pure, so
 *  the contract is testable without a DOM. */
export const nextRovingIndex = (
    key: string,
    current: number,
    count: number,
    orientation: NonNullable<RovingOptions['orientation']>,
): number | null => {
    if (count === 0) return null;
    if (key === 'Home') return 0;
    if (key === 'End') return count - 1;
    if (PREV[orientation].includes(key)) return current < 0 ? count - 1 : (current - 1 + count) % count;
    if (NEXT[orientation].includes(key)) return current < 0 ? 0 : (current + 1) % count;
    return null;
};

/** The keydown handler for a composite container. Put it on the element that
 *  carries the composite role. */
export const rovingKeyDown = (options: RovingOptions) => (event: React.KeyboardEvent<HTMLElement>): void => {
    const { role, activate = false, onEscape } = options;
    const orientation = options.orientation ?? (role === 'tab' ? 'horizontal' : role === 'radio' ? 'both' : 'vertical');
    if (event.key === 'Escape' && onEscape) {
        event.preventDefault();
        event.stopPropagation();
        event.nativeEvent.stopImmediatePropagation?.();
        onEscape();
        return;
    }
    const items = rovingItems(event.currentTarget, role);
    const target = event.target as HTMLElement;
    const current = items.findIndex(item => item === target || item.contains(target));
    if ((event.key === 'Enter' || event.key === ' ') && current >= 0) {
        const item = items[current];
        if (item.tagName !== 'BUTTON' && item.tagName !== 'A' && item.tagName !== 'INPUT') {
            event.preventDefault();
            item.click();
        }
        return;
    }
    const next = nextRovingIndex(event.key, current, items.length, orientation);
    if (next === null) return;
    event.preventDefault();
    const item = items[next];
    item.focus();
    if (activate) item.click();
};

/** A stable ref callback for a menu or listbox that should take focus when it
 *  opens: the first enabled item is focused once, on mount, unless focus is
 *  already inside (a search field, say). Stable on purpose — an inline arrow
 *  would refocus on every render. */
export const focusFirstMenuItem = (el: HTMLElement | null): void => {
    if (!el || el.contains(document.activeElement)) return;
    const first = rovingItems(el, 'menuitem')[0] ?? rovingItems(el, 'option')[0];
    first?.focus({ preventScroll: true });
};
