/**
 * Notes whether the keyboard moved the focus, so that a frame shows only then. The browser's `:focus-visible` also
 * shows it after a click into a text field. A navigation key turns it on, mouse and wheel turn it off, and typing
 * changes nothing. `index.css` reads the mark.
 */

const NAVIGATION_KEYS = new Set([
    'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown',
]);

type NavModality = 'keyboard' | 'pointer';

const setNavModality = (modality: NavModality): void => {
    if (typeof document === 'undefined') return;
    document.documentElement.dataset.navModality = modality;
};

const onKeyDown = (event: KeyboardEvent): void => {
    if (NAVIGATION_KEYS.has(event.key)) setNavModality('keyboard');
};

const toPointer = (): void => setNavModality('pointer');

let installed = false;

/** Idempotent: called from the entry, and from tests that need a clean slate. */
export const installNavModalityTracking = (): void => {
    if (installed || typeof window === 'undefined') return;
    installed = true;
    // Capture phase, because a control that stops propagation must not be able to
    // hide the fact that the mouse was used.
    window.addEventListener('pointerdown', toPointer, { capture: true });
    window.addEventListener('wheel', toPointer, { capture: true, passive: true });
    window.addEventListener('keydown', onKeyDown, { capture: true });
};
