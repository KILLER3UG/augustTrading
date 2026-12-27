import React, { useEffect, useRef, useState } from 'react';
import { ChevronRight } from './Icons';
import { formatElapsed } from './elapsed';
import { subscribeSharedTicker } from '../../hooks/useSharedTicker';
import {
    INITIAL_STEADY_STATUS,
    stepSteadyStatus,
    type SteadyStatusState,
} from '../../utils/steadyStatusCore';

/** "Thought for 14s", used here and by ReasoningRow. */
export const thoughtForLabel = (seconds: number): string => `Thought for ${formatElapsed(seconds)}`;

export interface AnalyzedRowProps {
    /** The turn is still working (streaming, no answer text yet) — the
     *  timeline stays OPEN live and the duration ticks. */
    running?: boolean;
    className?: string;
    /** The settled header's tool count — "4 tools". Omitted when the turn
     *  called no tool. */
    summary?: string | null;
    /** The stored working time. Only used when nothing is running, for example after a reload. */
    persistedMs?: number;
    /** When the turn started, so that the time goes on correctly if the row is drawn anew. */
    startedAt?: number;
    /**
     * What the turn is doing now, such as "Reading the order book", from its own tool lines (utils/turnStatus.ts).
     * Without it: "Analyzing".
     */
    activity?: string | null;
    /** Auto-fold completed multi-tool runs into a single expandable summary row. Default true. */
    autoFold?: boolean;
    /** Parsed paired tool call count (drives folded multi-tool summary when >= 2). */
    toolCount?: number;
    /** Optional deterministic descriptive 1-line collapsed summary when tools ran. */
    descriptiveSummary?: string | null;
    /** Optional overflow count for narrowed train-car activity summaries (+N chip). */
    activityOverflowCount?: number;
    /** Optional testid placed on the `<summary>` element when showing the folded multi-tool roll-up. */
    foldSummaryTestId?: string;
    children: React.ReactNode;
}

/**
 * The header of a turn's work: "Thought for 14s · 4 tools". It opens to the list of steps, and each step opens by
 * itself. The time ends where the answer begins.
 */
const AnalyzedRow: React.FC<AnalyzedRowProps> = ({
    running = false,
    className = '',
    summary,
    persistedMs,
    startedAt,
    activity,
    autoFold = true,
    toolCount,
    descriptiveSummary,
    activityOverflowCount = 0,
    foldSummaryTestId,
    children,
}) => {
    // Closed at the start; the line itself says what is happening. Only the check view opens it.
    const [open, setOpen] = useState(!autoFold);
    const turnStartMs = typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt : null;
    const wasRunningRef = useRef(running);
    const startedAtRef = useRef<number | null>(turnStartMs ?? (running ? Date.now() : null));
    const [liveSeconds, setLiveSeconds] = useState<number | null>(
        running
            ? Math.max(0, Math.round((Date.now() - (turnStartMs ?? Date.now())) / 1000))
            : null,
    );
    const [settledSeconds, setSettledSeconds] = useState<number | null>(null);

    useEffect(() => {
        if (running && !wasRunningRef.current) {
            startedAtRef.current = turnStartMs ?? Date.now();
        }
        if (wasRunningRef.current && !running) {
            const start = startedAtRef.current;
            setSettledSeconds(start !== null ? Math.max(0, Math.round((Date.now() - start) / 1000)) : null);
            startedAtRef.current = null;
            // Settling folds the log only when auto-fold is enabled.
            if (autoFold) setOpen(false);
        }
        wasRunningRef.current = running;
    }, [running, turnStartMs, autoFold]);

    useEffect(() => {
        if (!running) setOpen(!autoFold);
    }, [autoFold, running]);

    // One clock for all rows, instead of a timer for each.
    useEffect(() => {
        if (!running) {
            setLiveSeconds(null);
            return;
        }
        const start = turnStartMs ?? startedAtRef.current ?? Date.now();
        const elapsed = (): number => Math.max(0, Math.round((Date.now() - start) / 1000));
        setLiveSeconds(elapsed());
        return subscribeSharedTicker(() => setLiveSeconds(elapsed()));
    }, [running, turnStartMs]);

    // The running clock first, then the time it stopped at, then the stored one. Never "0s".
    const seconds = running
        ? liveSeconds
        : settledSeconds ?? (typeof persistedMs === 'number' ? Math.max(0, Math.round(persistedMs / 1000)) : null);
    // Running: what it does and how long. Finished: the time and the number of calls.
    const workSummary = (summary ?? '').trim();
    const ranTools = workSummary.length > 0;
    const foldedToolCount = typeof toolCount === 'number' ? toolCount : 0;
    const showFoldRollup = !running && autoFold && foldedToolCount >= 2;
    // Holds each text for a moment, so that quick changes don't flicker. Important ones show at once.
    const rawRunningActivity = running ? ((activity ?? '').trim() || 'Analyzing') : null;
    const steadyRef = useRef<SteadyStatusState>(INITIAL_STEADY_STATUS);
    const [steadyActivity, setSteadyActivity] = useState<string | null>(rawRunningActivity);

    useEffect(() => {
        const res = stepSteadyStatus(steadyRef.current, rawRunningActivity, Date.now());
        steadyRef.current = res.state;
        setSteadyActivity(res.visible);
        if (res.nextWakeMs === null) return undefined;
        const timer = window.setTimeout(() => {
            const next = stepSteadyStatus(steadyRef.current, rawRunningActivity, Date.now());
            steadyRef.current = next.state;
            setSteadyActivity(next.visible);
        }, res.nextWakeMs);
        return () => window.clearTimeout(timer);
    }, [rawRunningActivity]);

    const runningActivity = (steadyActivity ?? rawRunningActivity ?? '').trim();
    const cleanDescriptive = (descriptiveSummary ?? '').trim();
    const useDescriptive = !running && cleanDescriptive.length > 0 && foldedToolCount >= 1;
    const label = running
        ? (runningActivity || 'Analyzing')
        : useDescriptive
            ? cleanDescriptive
            : showFoldRollup
                ? `Used ${foldedToolCount} tools · view work`
                : seconds !== null
                    ? thoughtForLabel(Math.max(1, seconds))
                    : 'Thought';
    const detail = running
        ? (seconds !== null ? (runningActivity ? ` · ${formatElapsed(seconds)}` : ` for ${formatElapsed(seconds)}`) : '')
        : (useDescriptive || showFoldRollup)
            ? ''
            : (ranTools ? ` · ${workSummary}` : '');

    return (
        <details
            className={`reasoning-row analyzed-row ${open ? 'is-open' : ''} ${className}`.trim()}
            data-state={running ? 'running' : 'ok'}
            data-open={open ? 'true' : 'false'}
            data-testid="analyzed-row"
            open={open}
            onToggle={e => {
                // Nested Thinking/tool disclosures must not toggle the work
                // card that contains them. Only this summary owns its state.
                if (e.target !== e.currentTarget) return;
                setOpen((e.target as HTMLDetailsElement).open);
            }}
        >
            <summary
                className="reasoning-row-summary"
                data-testid={foldSummaryTestId}
                aria-expanded={open}
                aria-label={`${label}${detail} — ${open ? 'collapse' : 'expand'}`}
            >
                {running && (
                    <span className="flex shrink-0 items-center gap-0.5" aria-hidden="true">
                        {[0, 1, 2].map(i => (
                            <span key={i} className="h-1 w-1 animate-pulse rounded-full bg-zinc-400/90 motion-reduce:animate-none" style={{ animationDelay: `${i * 150}ms` }} />
                        ))}
                    </span>
                )}
                <span
                    key={running ? `drum-${label}` : 'settled'}
                    className={`reasoning-row-label ${running ? 'motion-tool-shimmer motion-word-drum font-figure text-ui-xs tabular-nums' : ''}`}
                >
                    {label}{detail}
                </span>
                {!running && activityOverflowCount > 0 && (
                    <span
                        className="ml-1 shrink-0 rounded-badge border border-hairline bg-surface-panel/50 px-1.5 py-0.5 font-figure text-ui-2xs tabular-nums text-zinc-400"
                        data-testid="activity-overflow-chip"
                    >
                        +{activityOverflowCount}
                    </span>
                )}
                <ChevronRight
                    className={`reasoning-row-chevron transition-transform duration-200 ease-[var(--ease-out-quart)] ${open ? 'rotate-90 text-zinc-300' : ''}`}
                    aria-hidden="true"
                />
            </summary>
            <div className="reasoning-row-body analyzed-row-body">
                <div className="motion-collapse-grid" data-open={open ? 'true' : 'false'}>
                    {/* One card with a thin line between the steps. */}
                    <div className="work-card">
                        {children}
                    </div>
                </div>
            </div>
        </details>
    );
};

export default React.memo(AnalyzedRow);
