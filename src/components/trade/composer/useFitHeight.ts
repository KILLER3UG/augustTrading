import { useLayoutEffect } from 'react';
import type React from 'react';

/** In px. */
const MIN_HEIGHT = 40;
const MAX_HEIGHT = 160;

/** Grows a text box with its text, and fits it again when its width changes. */
export const useFitHeight = (ref: React.RefObject<HTMLTextAreaElement | null>, text: string): void => {
    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return;
        const fit = (): void => {
            el.style.height = 'auto';
            el.style.height = `${Math.min(Math.max(el.scrollHeight, MIN_HEIGHT), MAX_HEIGHT)}px`;
        };
        fit();
        const host = el.parentElement;
        if (!host || typeof ResizeObserver === 'undefined') return;
        let lastWidth = host.clientWidth;
        const observer = new ResizeObserver(entries => {
            const width = Math.round(entries[0]?.contentRect.width ?? 0);
            if (width === lastWidth) return;
            lastWidth = width;
            fit();
        });
        observer.observe(host);
        return () => observer.disconnect();
    }, [text, ref]);
};
