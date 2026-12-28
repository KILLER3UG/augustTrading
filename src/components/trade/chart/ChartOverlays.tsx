/** The small labels, buttons and fields that lie over the chart. */

import React from 'react';
import type { PaperHandlePreview } from '../../../services/trade/positionHandleCore';
import { toneClass } from '../../../utils/runStatus';
import { ChevronRight } from '../../shared/Icons';
import type { MeasureReadout } from './hooks/useDrawingPlacement';

export const ChartNotice: React.FC<{ message: string }> = ({ message }) => (
    <div
        data-testid="chart-action-notice"
        role="status"
        className="pointer-events-none absolute bottom-9 left-1/2 z-30 -translate-x-1/2 whitespace-nowrap rounded-control border border-hairline bg-surface-page/95 px-2.5 py-1 font-figure text-ui-dense text-zinc-200 shadow-elevated"
    >
        {message}
    </div>
);

const moveTo = ({ x, y }: { x: number; y: number }): React.CSSProperties => ({ transform: `translate3d(${x}px, ${y}px, 0)` });

export const MeasureLabel: React.FC<{ readout: MeasureReadout }> = ({ readout }) => (
    <div
        data-testid="chart-measure-readout"
        style={moveTo(readout)}
        className="pointer-events-none absolute left-0 top-0 z-20 whitespace-nowrap rounded-control border border-hairline bg-surface-page/95 px-2 py-1 font-figure text-ui-dense tabular-nums text-zinc-200 shadow-elevated will-change-transform"
    >
        {readout.metrics.formattedSummary}
    </div>
);

export interface PaperDragPreview { x: number; y: number; preview: PaperHandlePreview }

/** What a paper trade would make if the dragged line stayed here. */
export const PaperDragLabel: React.FC<{ drag: PaperDragPreview }> = ({ drag }) => (
    <div
        data-testid="paper-handle-preview-pill"
        style={moveTo(drag)}
        className={`pointer-events-none absolute left-0 top-0 z-30 whitespace-nowrap rounded-control border border-hairline bg-surface-page/95 px-2 py-1 font-figure text-ui-dense tabular-nums shadow-elevated will-change-transform ${
            toneClass(drag.preview.valid && drag.preview.pnlUsd >= 0 ? 'positive' : 'negative')
        }`}
    >
        {drag.preview.pillText}
    </div>
);

export const VerdictChip: React.FC<{ labels: string[] }> = ({ labels }) => (
    /* Above the volume bars, which fill the bottom 18%. */
    <span className="pointer-events-none absolute bottom-[19%] right-20 z-10 rounded-full border border-hairline bg-surface-panel/90 px-2 py-0.5 text-ui-2xs text-zinc-400" title="Current verdict levels drawn on the chart" data-testid="verdict-overlay-chip">
        Verdict overlay · {labels.join(' ')}
    </span>
);

/** Drawings made on a lower timeframe are hidden, unless this is pressed. */
export const LowerTfButton: React.FC<{ count: number; showing: boolean; onToggle: () => void }> = ({ count, showing, onToggle }) => (
    <button
        type="button"
        data-testid="lower-tf-hidden-pill"
        onClick={onToggle}
        title={showing
            ? 'Hide the lower-timeframe drawings again'
            : 'Temporarily show the drawings anchored on lower timeframes'}
        className="absolute bottom-2 left-3 z-10 rounded-full border border-hairline bg-surface-panel/80 px-2 py-0.5 font-figure text-ui-2xs text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
    >
        {count} lower-TF hidden{showing ? ' · showing' : ''}
    </button>
);

export const RailExpandButton: React.FC<{ onExpand: () => void }> = ({ onExpand }) => (
    <button
        type="button"
        data-testid="rail-expand-toggle"
        onClick={onExpand}
        title="Expand drawing rail (Ctrl+Alt+D)"
        aria-label="Expand drawing rail"
        className="absolute bottom-2 left-1.5 z-20 flex h-6 w-6 items-center justify-center rounded-control border border-hairline bg-surface-page text-zinc-400 transition-colors hover:bg-surface-panel hover:text-zinc-100"
    >
        <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
);

/** The field for the text of a note. Escape deletes the note. */
export const TextNoteEditor: React.FC<{
    at: { x: number; y: number };
    text: string;
    hostWidth: number;
    onChange: (text: string) => void;
    onDone: () => void;
    onCancel: () => void;
}> = ({ at, text, hostWidth, onChange, onDone, onCancel }) => (
    <input
        autoFocus
        data-testid="text-note-editor"
        defaultValue={text}
        onChange={ev => onChange(ev.target.value)}
        onKeyDown={ev => {
            if (ev.key === 'Enter') onDone();
            if (ev.key === 'Escape') onCancel();
        }}
        onBlur={onDone}
        placeholder="Type a note…"
        className="absolute z-20 w-40 rounded-control border border-line bg-surface-panel px-1.5 py-0.5 text-ui-dense text-zinc-100 focus:outline-none"
        style={{ left: Math.min(at.x + 6, Math.max(8, hostWidth - 170)), top: Math.max(4, at.y - 24) }}
    />
);
