import { useEffect, useRef } from 'react';

/**
 * Calls the function when Escape is pressed. With several windows open, only the top one gets it. While a menu is open
 * (`data-menu-open` on the body), nothing happens here, because the menu closes first.
 */
const escapeStack: Array<() => void> = [];
let listenerAttached = false;

function handleGlobalEscape(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return;
  if (document.body.getAttribute('data-menu-open') === '1') return;
  const top = escapeStack[escapeStack.length - 1];
  if (!top) return;
  e.stopPropagation();
  top();
}

export function useEscapeClose(active: boolean, onEscape: () => void): void {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useEffect(() => {
    if (!active) return;

    const entry = () => onEscapeRef.current();
    escapeStack.push(entry);
    if (!listenerAttached) {
      document.addEventListener('keydown', handleGlobalEscape, true);
      listenerAttached = true;
    }

    return () => {
      const idx = escapeStack.lastIndexOf(entry);
      if (idx !== -1) escapeStack.splice(idx, 1);
      if (escapeStack.length === 0 && listenerAttached) {
        document.removeEventListener('keydown', handleGlobalEscape, true);
        listenerAttached = false;
      }
    };
  }, [active]);
}
