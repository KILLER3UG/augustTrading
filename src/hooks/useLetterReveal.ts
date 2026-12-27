/**
 * Shows arriving text evenly, a few letters at a time, and faster when much is waiting. The caller formats it.
 * - It uses a timer, which also runs in a hidden window. When the tab is hidden, the whole text shows.
 * - With `active=false` the whole text shows at once.
 * - A row that is drawn anew with a long text doesn't start again.
 */

import { useEffect, useRef, useState } from 'react';
import { getIdleMotionEnabled, subscribeIdleMotion } from '../services/desk/idleMotion';
import { CHARS_PER_TICK, nextRevealLength } from '../utils/revealPacing';
import { commonPrefixLength } from '../utils/markdownBlocksCore';

const TICK_MS = 16;
/** More text than this at the start means the row was there before. It is shown at once, and only new text is typed. */
const INSTANT_MOUNT_CHARS = 120;

const prefersReducedMotion = (): boolean => typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export const useLetterReveal = (text: string, active: boolean): string => {
    const [idleMotion, setIdleMotion] = useState<boolean>(getIdleMotionEnabled);
    useEffect(() => subscribeIdleMotion(setIdleMotion), []);
    const reduced = prefersReducedMotion() || !idleMotion;
    const [revealed, setRevealed] = useState(
        active
            ? (text.length > INSTANT_MOUNT_CHARS ? text.length : Math.min(text.length, Math.max(12, CHARS_PER_TICK)))
            : text.length,
    );
    const previous = useRef(text);
    const targetLenRef = useRef(text.length);
    targetLenRef.current = text.length;
    const textRef = useRef(text);
    textRef.current = text;

    useEffect(() => {
        const prior = previous.current;
        previous.current = text;
        if (!active) {
            setRevealed(text.length);
            return;
        }
        if (prior.length === 0 && text.length > 0) {
            setRevealed(Math.min(text.length, Math.max(12, CHARS_PER_TICK)));
            return;
        }
        if (prior.length > 0 && !text.startsWith(prior)) {
            // The text was changed, not only added to. What both have in common stays. Otherwise a long answer would
            // start again from the first letter.
            const kept = commonPrefixLength(prior, text);
            setRevealed(current => (kept > 0
                ? Math.min(current, kept)
                : Math.min(text.length, Math.max(12, CHARS_PER_TICK))));
            return;
        }
        setRevealed(current => Math.min(current, text.length));
    }, [text, active]);

    useEffect(() => {
        if (!active) {
            setRevealed(targetLenRef.current);
            return;
        }
        if (reduced) {
            setRevealed(targetLenRef.current);
            return;
        }
        // A hidden tab must never leave the tail unrendered.
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            setRevealed(targetLenRef.current);
            return;
        }
        // The timer must not depend on the length of the text: fast messages would stop it before it runs.
        const timer = window.setInterval(() => {
            setRevealed(current => (current >= targetLenRef.current
                ? current
                : nextRevealLength(current, textRef.current)));
        }, TICK_MS);
        return () => window.clearInterval(timer);
    }, [active, reduced]);

    useEffect(() => {
        if (!active) return;
        const snapWhenHidden = (): void => {
            if (document.visibilityState === 'hidden') setRevealed(targetLenRef.current);
        };
        document.addEventListener('visibilitychange', snapWhenHidden);
        return () => document.removeEventListener('visibilitychange', snapWhenHidden);
    }, [active]);

    if (reduced || !active) return text;
    // Until then, a changed text shows only the common part, so that nothing jumps or goes blank.
    const isAppend = text.startsWith(previous.current) || previous.current.length === 0;
    const limit = isAppend ? revealed : Math.min(revealed, commonPrefixLength(previous.current, text));
    return text.slice(0, Math.min(limit, text.length));
};
