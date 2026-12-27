import type React from 'react';

/**
 * Keyboard control for tabs, choices and menus, whose roles promise arrow keys to screen readers.
 * - Arrows move and start over at the end; Home and End jump.
 * - `activate`: moving to an item also chooses it, by a click.
 * - Enter and Space click an item that isn't a button.
 * - `onEscape` closes a menu, and the key goes no further, or it would stop a running analysis.
 * Items that are off are skipped.
 */

type RovingRole = 'tab' | 'radio' | 'menuitem' | 'option';

interface RovingOptions {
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
const rovingItems = (container: HTMLElement, role: RovingRole): HTMLElement[] =>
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

/**
 * Puts the focus on the first item when a menu opens, unless it is already inside. Always the same function, or it
 * would run at every render.
 */
export const focusFirstMenuItem = (el: HTMLElement | null): void => {
    if (!el || el.contains(document.activeElement)) return;
    const first = rovingItems(el, 'menuitem')[0] ?? rovingItems(el, 'option')[0];
    first?.focus({ preventScroll: true });
};
