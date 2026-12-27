/** Small buttons below a message, for the dock and the Chat page. They are always visible. */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Copy, Pin, RotateCcw } from './Icons';
import { copyText } from '../../utils/clipboard';
import { DONE } from '../../utils/runStatus';
import MarkdownContent from './MarkdownContent';
import { useLetterReveal } from '../../hooks/useLetterReveal';
import { getIdleMotionEnabled, subscribeIdleMotion } from '../../services/desk/idleMotion';
import {
    appendStreamChunk,
    canRenderPlainStreamingProse,
    splitStableMarkdownBlocks,
    type StreamFadeChunk,
} from '../../utils/markdownBlocksCore';

/** On the trader's own message: ask again. The answers after it are dropped. */
export const RetryChip: React.FC<{ onRetry: () => void; className?: string }> = ({ onRetry, className = '' }) => (
    <button type="button"
        onClick={onRetry}
        aria-label="Retry this message"
        title="Retry — regenerate the answer"
        className={`flex items-center hit-target rounded-control px-1.5 py-0.5 text-ui-xs text-zinc-500 transition-colors hover:bg-white/[0.06] hover:text-zinc-200 focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500 ${className}`.trim()}>
        <RotateCcw className="h-3 w-3" aria-hidden="true" />
    </button>
);

export const CopyChip: React.FC<{ text: string; className?: string }> = ({ text, className = '' }) => {
    const [copied, setCopied] = useState(false);
    return (
        <button type="button"
            onClick={() => { void copyText(text).then(ok => { if (ok) { setCopied(true); window.setTimeout(() => setCopied(false), 1400); } }); }}
            aria-label={copied ? 'Copied' : 'Copy message'} title={copied ? 'Copied' : 'Copy this message'}
            className={`flex items-center hit-target rounded-control px-1.5 py-0.5 text-ui-xs text-zinc-500 transition-colors hover:bg-white/[0.06] hover:text-zinc-200 focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500 ${className}`.trim()}>
            {copied ? <Check className={`h-3 w-3 ${DONE.text}`} aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
        </button>
    );
};

/** Pins an answer. It stays visible while pinned. */
export const PinChip: React.FC<{ pinned: boolean; onToggle: () => void }> = ({ pinned, onToggle }) => (
    <button type="button"
        onClick={onToggle}
        aria-pressed={pinned}
        aria-label={pinned ? 'Unpin this signal' : 'Pin this signal'}
        title={pinned
            ? 'Pinned — tracked in the Pinned list (header tray). Click to remove.'
            : 'Pin this signal to the Pinned list. It tracks the setup; it does not arm a price trigger.'}
        className={`flex items-center gap-1 hit-target rounded-control px-1.5 py-0.5 text-ui-xs transition-colors hover:bg-white/[0.06] ${
            pinned ? 'text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'
        }`}>
        <Pin className={`h-3 w-3 ${pinned ? 'fill-current' : ''}`} aria-hidden="true" />
    </button>
);

/** Shows how hard the model thought for this answer. It can't be changed here. The names come from effortScale.ts. */

/**
 * The answer while it is written. The text appears evenly, however it arrives, and at once when the turn ends, the tab
 * is hidden or less motion is wanted. Finished paragraphs keep their key, so that only new text fades in.
 */
const PARSE_STEP = 8;
const PARSE_MAX_STALE_MS = 40;
const MAX_ACTIVE_FADE_SPANS = 8;
/** More text than this at the start means the row was already there before. */
const REMOUNT_SETTLED_CHARS = 120;

const prefersOsReducedMotion = (): boolean => typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export const FadingText: React.FC<{
    text: string;
    streaming: boolean;
    className?: string;
    onRevealProgress?: (revealedLen: number, totalLen: number) => void;
}> = ({ text, streaming, className, onRevealProgress }) => {
    const [idleMotion, setIdleMotion] = useState<boolean>(getIdleMotionEnabled);
    useEffect(() => subscribeIdleMotion(setIdleMotion), []);
    const motionEnabled = idleMotion && !prefersOsReducedMotion();
    const visible = useLetterReveal(text, streaming);
    useEffect(() => {
        onRevealProgress?.(visible.length, text.length);
    }, [visible.length, text.length, onRevealProgress]);
    const typingRef = useRef<HTMLDivElement>(null);
    const scrollerRef = useRef<HTMLElement | null>(null);
    // The reader wins: scrolling up in any way stops the automatic scrolling until they are back at the bottom.
    const detachedRef = useRef(false);
    const lastPinnedTopRef = useRef<number | null>(null);
    const detachCleanupRef = useRef<(() => void) | null>(null);
    useEffect(() => () => { detachCleanupRef.current?.(); }, []);
    // The finished markdown of the paragraph that is still growing; written during render, see conventions.md.
    const parsedRef = useRef<{ blockIdx: number; len: number; at: number; node: React.ReactNode }>({ blockIdx: -1, len: -1, at: 0, node: null });
    // The pieces of plain text, so that only new letters fade in.
    const proseTrackRef = useRef<{
        blockIdx: number;
        chunks: StreamFadeChunk[];
    }>({ blockIdx: -1, chunks: [] });
    const mountedBlocksRef = useRef<Set<number>>(new Set());
    const prevVisibleLenRef = useRef(0);
    // A text that was streamed here keeps its paragraphs at the end. Building it anew would make it flash.
    const streamedRef = useRef(false);
    // Paragraphs that weren't shown yet when the turn ended fade in, once.
    const settleFadeRef = useRef<Set<number> | null>(null);
    // A long text at the first render was on screen before, so it doesn't fade in again.
    const firstStreamRenderRef = useRef(true);

    // Keeps the view at the bottom while the text grows, unless the reader scrolled up.
    useLayoutEffect(() => {
        if (!streaming) {
            detachCleanupRef.current?.();
            detachCleanupRef.current = null;
            detachedRef.current = false;
            lastPinnedTopRef.current = null;
            scrollerRef.current = null;
            mountedBlocksRef.current.clear();
            prevVisibleLenRef.current = 0;
            proseTrackRef.current = { blockIdx: -1, chunks: [] };
            return;
        }
        if (!scrollerRef.current) {
            let node: HTMLElement | null = typingRef.current?.parentElement ?? null;
            while (node && node !== document.body) {
                const overflowY = getComputedStyle(node).overflowY;
                if ((overflowY === 'auto' || overflowY === 'scroll')
                    && node.scrollHeight > node.clientHeight) {
                    scrollerRef.current = node;
                    const scroller = node;
                    let touchY: number | null = null;
                    const detach = (): void => { detachedRef.current = true; };
                    const onWheel = (e: WheelEvent): void => { if (e.deltaY < 0) detach(); };
                    const onTouchStart = (e: TouchEvent): void => { touchY = e.touches[0]?.clientY ?? null; };
                    const onTouchMove = (e: TouchEvent): void => {
                        const y = e.touches[0]?.clientY;
                        if (touchY !== null && typeof y === 'number' && y > touchY + 2) detach();
                        if (typeof y === 'number') touchY = y;
                    };
                    const onScroll = (): void => {
                        const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
                        // Back at the very bottom: the reader re-attached.
                        if (distance <= 4) { detachedRef.current = false; return; }
                        // Moved UP from where the follow last put it (keys,
                        // scrollbar drag): that is the reader, not the stream.
                        const pinned = lastPinnedTopRef.current;
                        if (pinned !== null && scroller.scrollTop < pinned - 2) detach();
                    };
                    scroller.addEventListener('wheel', onWheel, { passive: true });
                    scroller.addEventListener('touchstart', onTouchStart, { passive: true });
                    scroller.addEventListener('touchmove', onTouchMove, { passive: true });
                    scroller.addEventListener('scroll', onScroll, { passive: true });
                    detachCleanupRef.current = () => {
                        scroller.removeEventListener('wheel', onWheel);
                        scroller.removeEventListener('touchstart', onTouchStart);
                        scroller.removeEventListener('touchmove', onTouchMove);
                        scroller.removeEventListener('scroll', onScroll);
                    };
                    break;
                }
                node = node.parentElement;
            }
        }
        const scroller = scrollerRef.current;
        if (!scroller || detachedRef.current || scroller.dataset.followPinned === 'false') return;
        const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        // Only when there is something below. Setting the position at every step would undo a scroll of the reader that
        // the browser hasn't reported yet.
        const ownerPinned = scroller.dataset.followPinned === 'true';
        if (distance >= 1 && (ownerPinned || distance < 64)) {
            scroller.scrollTop = scroller.scrollHeight;
            lastPinnedTopRef.current = scroller.scrollTop;
        } else if (distance < 1) {
            // Noted, so that a move up by keyboard or scrollbar is noticed.
            lastPinnedTopRef.current = scroller.scrollTop;
        }
    }, [visible, streaming]);

    if (streaming && motionEnabled) {
        streamedRef.current = true;
        settleFadeRef.current = null;
        const { stableBlocks, activeTail } = splitStableMarkdownBlocks(visible);
        const activeIdx = stableBlocks.length;
        if (firstStreamRenderRef.current) {
            firstStreamRenderRef.current = false;
            if (visible.length > REMOUNT_SETTLED_CHARS) {
                for (let i = 0; i <= activeIdx; i += 1) mountedBlocksRef.current.add(i);
            }
        }
        if (visible.length < prevVisibleLenRef.current) {
            // The text got shorter. Paragraphs before this one are unchanged and must not fade in again.
            for (const idx of [...mountedBlocksRef.current]) {
                if (idx > activeIdx) mountedBlocksRef.current.delete(idx);
            }
            if (proseTrackRef.current.blockIdx > activeIdx) proseTrackRef.current = { blockIdx: -1, chunks: [] };
        }
        prevVisibleLenRef.current = visible.length;
        const mdClass = `!text-ui-base [&_p]:my-1 [&_li]:text-ui-base ${className ?? ''}`;

        let activeNode: React.ReactNode = null;
        if (activeTail) {
            if (canRenderPlainStreamingProse(activeTail)) {
                mountedBlocksRef.current.add(activeIdx);
                const prevChunks = proseTrackRef.current.blockIdx === activeIdx ? proseTrackRef.current.chunks : [];
                const nextChunks = appendStreamChunk(prevChunks, activeTail, Date.now(), 60, MAX_ACTIVE_FADE_SPANS);
                proseTrackRef.current = { blockIdx: activeIdx, chunks: nextChunks };
                activeNode = (
                    <div key={`block-${activeIdx}`} className="my-1 whitespace-pre-wrap text-ui-base leading-relaxed text-zinc-200">
                        {nextChunks.map(seg => (
                            seg.id === 0
                                ? <React.Fragment key="prefix">{seg.text}</React.Fragment>
                                : <span key={seg.id} className="motion-stream-chunk">{seg.text}</span>
                        ))}
                    </div>
                );
            } else {
                const isFirstMount = !mountedBlocksRef.current.has(activeIdx);
                mountedBlocksRef.current.add(activeIdx);
                const last = parsedRef.current;
                const now = Date.now();
                if (
                    last.blockIdx !== activeIdx
                    || last.len < 0
                    || activeTail.length < last.len
                    || (activeTail.length !== last.len && (activeTail.length - last.len >= PARSE_STEP || now - last.at >= PARSE_MAX_STALE_MS))
                ) {
                    parsedRef.current = {
                        blockIdx: activeIdx,
                        len: activeTail.length,
                        at: now,
                        node: <MarkdownContent content={activeTail} streaming className={mdClass} />,
                    };
                }
                activeNode = (
                    <div key={`block-${activeIdx}`} className={isFirstMount ? 'motion-stream-chunk' : undefined}>
                        {parsedRef.current.node}
                    </div>
                );
            }
        }

        const nodes: React.ReactNode[] = stableBlocks.map((block, i) => {
            const isFirstMount = !mountedBlocksRef.current.has(i);
            mountedBlocksRef.current.add(i);
            return (
                <div key={`block-${i}`} className={isFirstMount ? 'motion-stream-chunk' : undefined}>
                    <MarkdownContent content={block} className={mdClass} />
                </div>
            );
        });
        if (activeNode) nodes.push(activeNode);

        return (
            <div ref={typingRef} className={`text-ui-base leading-relaxed text-zinc-200 ${className ?? ''}`} data-streaming="true">
                {nodes}
            </div>
        );
    }

    if (streamedRef.current) {
        const { stableBlocks, activeTail } = splitStableMarkdownBlocks(text);
        const blocks = activeTail ? [...stableBlocks, activeTail] : stableBlocks;
        if (settleFadeRef.current === null) {
            settleFadeRef.current = new Set(blocks.map((_, i) => i).filter(i => !mountedBlocksRef.current.has(i)));
        }
        const fadeAtSettle = settleFadeRef.current;
        const mdClass = `!text-ui-base [&_p]:my-1 [&_li]:text-ui-base ${className ?? ''}`;
        return (
            <div ref={typingRef} className={`text-ui-base leading-relaxed text-zinc-200 ${className ?? ''}`}>
                {blocks.map((block, i) => (
                    <div key={`block-${i}`} className={motionEnabled && fadeAtSettle.has(i) ? 'motion-stream-chunk' : undefined}>
                        <MarkdownContent content={block} className={mdClass} />
                    </div>
                ))}
            </div>
        );
    }

    return (
        <MarkdownContent content={text} streaming={false} className={`!text-ui-base [&_p]:my-1 [&_li]:text-ui-base ${className ?? ''}`} />
    );
};
