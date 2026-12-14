/**
 * useLetterReveal — the fast typewriter for streamed text.
 *
 * The provider delivers chunks, not letters; a big chunk lands at once. This
 * reveals the text at a steady 3 characters per frame (faster when a burst
 * builds a backlog), so the reader sees it written without waiting for the
 * stream to finish.
 *
 * SAFETY RULES (the reason the old rAF prefix reveal was removed):
 *  · timer-based, not rAF: it still advances when the window is hidden;
 *  · `visibilitychange` snaps to the full text the moment the tab hides;
 *  · `active=false` returns the full text immediately at settle;
 *  · a remount with an existing long text starts at the end (no replay);
 *  · copy/action chips read the source text, never the revealed prefix.
 *
 * It intentionally reveals a STRING. Callers decide what the string is:
 * `FadingText` re-parses the revealed prefix as markdown in buckets
 * (PARSE_STEP), so the answer formats as it arrives; the thinking trace in
 * `ReasoningRow` parses at settle. Re-parsing on EVERY letter is the
 * expensive, flickering version — the bucket bounds the frequency.
 */

import { useEffect, useRef, useState } from 'react';
import { getIdleMotionEnabled, subscribeIdleMotion } from '../services/desk/idleMotion';
import { CHARS_PER_TICK, nextRevealLength } from '../utils/revealPacing';
import { commonPrefixLength } from '../utils/markdownBlocksCore';

const TICK_MS = 16;
/** A mount with more text than this is a surface hop mid-stream, not a first
 *  chunk: show it whole and type only what arrives next. */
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
            // The text was EDITED mid-stream (a marker peeled, a tail
            // trimmed), not replaced: keep what both versions share and type
            // on from there. Retyping from the first letter is what made a
            // long answer visibly start over. Only a text that shares nothing
            // with the last one starts from its first slice.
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
        // Keep the interval stable while active: depending on text.length tore down
        // the timer before it could fire whenever SSE chunks arrived faster than 16ms.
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
    // An edited text shows only the part it shares with what was on screen
    // until the effect re-bases the reveal — never its new body at once, and
    // never a blank frame (the blank-then-retype was the visible restart).
    const isAppend = text.startsWith(previous.current) || previous.current.length === 0;
    const limit = isAppend ? revealed : Math.min(revealed, commonPrefixLength(previous.current, text));
    return text.slice(0, Math.min(limit, text.length));
};
