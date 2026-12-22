/**
 * SegmentedMeter — ultra-compact monochrome 7-dash (26x8px) context/quota
 * meter with optional hover breakdown popover (ported from OpenCode's
 * `packages/desktop/crates/opencode-ui/src/go_meter.rs`).
 */

import React, { useState } from 'react';

export interface SegmentedMeterRow {
    readonly id: string;
    readonly label: string;
    readonly valueText: string;
    readonly pct: number;
}

export interface SegmentedMeterProps {
    /** Fill percentage in [0, 100]. */
    pct: number;
    /** Accessible label and tooltip summary. */
    label: string;
    /** Optional detailed breakdown shown in a clean monochrome hover popover. */
    rows?: readonly SegmentedMeterRow[];
    onClick?: () => void;
    testId?: string;
}

const DASH_COUNT = 7;

const SegmentedMeter: React.FC<SegmentedMeterProps> = ({
    pct,
    label,
    rows,
    onClick,
    testId = 'segmented-meter',
}) => {
    const [hovered, setHovered] = useState(false);
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    const filled = Math.round((clamped / 100) * DASH_COUNT);

    return (
        <div
            className="relative inline-flex items-center"
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
        >
            <button
                type="button"
                data-testid={testId}
                onClick={onClick}
                aria-label={label}
                title={rows?.length ? undefined : label}
                className="hover-instant flex h-6 min-w-6 items-center gap-1.5 rounded-control px-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            >
                <span className="inline-flex items-center gap-[2px]" aria-hidden="true">
                    {Array.from({ length: DASH_COUNT }, (_, idx) => (
                        <span
                            key={idx}
                            className={`h-[4px] w-[2px] rounded-full ${
                                idx < filled
                                    ? clamped >= 85
                                        ? 'bg-zinc-100'
                                        : 'bg-zinc-300'
                                    : 'bg-zinc-700'
                            }`}
                        />
                    ))}
                </span>
                <span className="font-figure text-ui-2xs tabular-nums text-zinc-400">
                    {clamped}%
                </span>
            </button>

            {hovered && rows && rows.length > 0 && (
                <div
                    role="tooltip"
                    data-testid={`${testId}-popover`}
                    className="motion-popover-in pointer-events-none absolute bottom-full right-0 z-shield mb-1.5 w-64 rounded-card border border-hairline bg-surface-panel p-2.5 shadow-elevated"
                >
                    <div className="mb-1.5 flex items-center justify-between gap-2 border-b border-hairline pb-1">
                        <span className="text-ui-2xs font-medium text-zinc-200">{label}</span>
                        <span className="font-figure text-ui-2xs tabular-nums text-zinc-400">{clamped}%</span>
                    </div>
                    <div className="space-y-1">
                        {rows.map(row => (
                            <div key={row.id} className="flex items-center justify-between gap-2 text-ui-2xs">
                                <span className="truncate text-zinc-400">{row.label}</span>
                                <span className="shrink-0 font-figure tabular-nums text-zinc-200">{row.valueText}</span>
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
};

export default React.memo(SegmentedMeter);
