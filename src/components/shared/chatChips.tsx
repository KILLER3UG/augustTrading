/**
 * The small row controls the Chart AI dock and the Agents surface both need. They
 * were module-local to `TradeChatPanel.tsx` only because there was one caller;
 * with two surfaces rendering the same transcript furniture, they live here so
 * the copy affordance and the row's visibility cannot drift.
 *
 * These chips are PERMANENTLY visible — the action row is always on, per the
 * reference. They used to be hover-released, which hid copy from anyone who did
 * not know to hunt for it; `group/msg` is gone from every caller, so a row does
 * not need a group class to make them appear.
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Brain, Check, Copy, Pin, RotateCcw } from './Icons';
import { copyText } from '../../utils/clipboard';
import { toneClass } from '../../utils/runStatus';
import MarkdownContent from './MarkdownContent';
import { effortChoiceOf } from './effortScale';
import { useLetterReveal } from '../../hooks/useLetterReveal';
import { getIdleMotionEnabled, subscribeIdleMotion } from '../../services/desk/idleMotion';
import {
    appendStreamChunk,
    canRenderPlainStreamingProse,
    splitStableMarkdownBlocks,
    type StreamFadeChunk,
} from '../../utils/markdownBlocksCore';
import type { ReasoningEffort } from '../../types/provider';

/** Hover chip on USER bubbles: re-run the turn from this message — the
 *  stale answer(s) after it are dropped and the model regenerates with
 *  fresh live context. */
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
            {copied ? <Check className={`h-3 w-3 ${toneClass('positive')}`} aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
        </button>
    );
};

/** Pin this verdict to the Pinned list. Unlike the other chips it is the one
 *  whose state must stay legible: a pinned signal that hides its own pinned
 *  indicator would leave the Pinned list unexplainable. */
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

/** The thinking tier this answer was produced under.
 *
 *  A MUTED chip, not a control: the tier was decided when the turn was sent
 *  (the composer's dial, or the task's own schedule), and the row's job is to
 *  REPORT it, not to offer a second place to change it. It says the thing the
 *  answer's text cannot: this was produced at a different tier than the one
 *  next to it, and a cost compared across two answers means nothing without
 *  it.
 *
 *  The label comes from the ONE ladder (`effortScale.ts`), the same table the
 *  composer's panel and its trigger read — a chip that spelled the tier its
 *  own way would drift from the control that set it. */
export const ThinkingTierChip: React.FC<{ effort: ReasoningEffort; className?: string }> = ({ effort, className = '' }) => {
    const label = effortChoiceOf(effort).label;
    return (
        <span
            data-testid="thinking-tier-chip"
            title={`Thinking tier: ${label}`}
            aria-label={`Thinking tier: ${label}`}
            className={`flex items-center gap-1 rounded-control px-1.5 py-0.5 text-ui-2xs text-zinc-600 ${className}`.trim()}
        >
            <Brain className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{label}</span>
        </span>
    );
};

/** The streamed answer, progressively revealed with calm per-segment opacity fade-in.
 *
 *  `useLetterReveal` paces chunked provider bursts smoothly using a timer
 *  (never an rAF-only trap that stalls when backgrounded) and snaps to the full
 *  text immediately at settle, on tab hide, or when reduced motion is active.
 *
 *  While streaming, completed top-level markdown blocks keep stable keys so
 *  settled paragraphs never re-fade or re-parse, while only newly arrived segments
 *  in the growing block fade in via `.stream-token-fade` / `.stream-block-fade`.
 */
const PARSE_STEP = 8;
const PARSE_MAX_STALE_MS = 40;
const MAX_ACTIVE_FADE_SPANS = 8;
/** A streaming mount already holding more than this is a remount, not a
 *  first chunk (`useLetterReveal` uses the same line for its instant mount). */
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
    // The reader's hand wins over the follow (owner, 2026-12-14: "I can't
    // swipe up while it generates"). Any upward wheel, touch drag, key or
    // scrollbar drag DETACHES the follow until the reader is back at the very
    // bottom; the old rule (re-pin whenever within 64px, every 16ms tick) caught
    // every small trackpad swipe and pulled it back down.
    const detachedRef = useRef(false);
    const lastPinnedTopRef = useRef<number | null>(null);
    const detachCleanupRef = useRef<(() => void) | null>(null);
    useEffect(() => () => { detachCleanupRef.current?.(); }, []);
    // Bucketed markdown node for formatted growing active block; written during
    // render per the repo's derived-cache idiom (conventions.md).
    const parsedRef = useRef<{ blockIdx: number; len: number; at: number; node: React.ReactNode }>({ blockIdx: -1, len: -1, at: 0, node: null });
    // Incremental fade-chunk slices for plain growing prose so only newly arrived
    // characters wear `.motion-stream-chunk` without re-fading settled prefix.
    const proseTrackRef = useRef<{
        blockIdx: number;
        chunks: StreamFadeChunk[];
    }>({ blockIdx: -1, chunks: [] });
    const mountedBlocksRef = useRef<Set<number>>(new Set());
    const prevVisibleLenRef = useRef(0);
    // Once this answer has streamed here, it keeps the per-block tree when it
    // settles: swapping to one whole-document parse replaced every node at the
    // last token — a visible flash on a long answer. Same keys, same blocks,
    // so React keeps every settled paragraph and only the tail re-renders.
    const streamedRef = useRef(false);
    // Blocks the stream ended before the reveal reached: they fade in at
    // settle instead of popping. Decided ONCE (the mounted set is cleared
    // after settle), so a later re-render never replays the fade.
    const settleFadeRef = useRef<Set<number> | null>(null);
    // First streaming render of THIS instance. A mount that arrives with a
    // long answer already received is a remount (surface hop, virtualized
    // row): what was on screen must not fade in again as if it were new.
    const firstStreamRenderRef = useRef(true);

    // Keep the transcript pinned while letters grow the answer. The check is a
    // live distance, not a flag: a reader who scrolled up stays where they are.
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
        // Write ONLY when the answer grew below the fold (distance >= 1). This
        // effect runs on every revealed frame, and a scrollTop write is an
        // ABSOLUTE offset: a wheel the compositor has already applied, but
        // whose wheel/scroll events the main thread has not dispatched yet, is
        // overwritten by it, so the reader's flick vanished before `onWheel`
        // could detach (render-probe: "an upward flick mid-stream is not
        // yanked back", flaky at ~60 no-op writes a second). At the bottom
        // there is nothing to follow, so there is nothing to write.
        const ownerPinned = scroller.dataset.followPinned === 'true';
        if (distance >= 1 && (ownerPinned || distance < 64)) {
            scroller.scrollTop = scroller.scrollHeight;
            lastPinnedTopRef.current = scroller.scrollTop;
        } else if (distance < 1) {
            // Already pinned: record where, so `onScroll` can still tell a
            // keyboard or scrollbar move up from this resting position.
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
            // An edit shrank the text. Blocks before the active one are still
            // the same blocks: only those past it are forgotten, so earlier
            // paragraphs never fade in a second time.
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
