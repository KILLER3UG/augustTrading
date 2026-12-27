/** The toolbar beside the selected drawing. */

import React from 'react';
import {
    DRAW_COLORS, drawWidthOf, nextDrawWidth, type ChartDrawing,
} from '../../../services/trade/chartDrawings';
import { isPositionBoxKind } from '../../../services/trade/positionBoxMath';
import {
    buildPositionBoxAuditPrompt, computePositionBoxReadout, type PositionBoxSizing,
} from '../../../services/trade/positionHandleCore';
import { fmtChartPrice } from '../../../utils/axisPriceFormat';
import type { ChartInterval } from '../../../utils/chartIntervals';
import { TONE, toneClass } from '../../../utils/runStatus';
import { BellIcon, Lock, MessageSquare, Target, Trash2, Unlock } from '../../shared/Icons';
import type { ScreenXY } from '../drawingHitTest';

interface DrawingSelectionToolbarProps {
    drawing: ChartDrawing;
    /** Where the drawing starts on screen. */
    anchor: ScreenXY;
    hostWidth: number;
    symbol: string;
    interval: ChartInterval;
    sizing: PositionBoxSizing;
    planMode: boolean;
    paperEnabled: boolean;
    inspectorOpen: boolean;
    onPatch: (fields: Partial<ChartDrawing>) => void;
    onArmWatch: (price: number, note: string) => void;
    onAskAugust: (text: string) => void;
    onStagePaper: (box: ChartDrawing) => void;
    onToggleInspector: () => void;
    onDelete: (id: string) => void;
}

export const DrawingSelectionToolbar: React.FC<DrawingSelectionToolbarProps> = ({
    drawing: sel, anchor, hostWidth, symbol, interval, sizing, planMode, paperEnabled, inspectorOpen,
    onPatch, onArmWatch, onAskAugust, onStagePaper, onToggleInspector, onDelete,
}) => {
    const locked = sel.locked === true;
    const left = Math.min(Math.max(8, anchor.x + 10), Math.max(8, hostWidth - (isPositionBoxKind(sel.kind) ? 520 : 420)));
    const top = Math.max(6, anchor.y - 40);
    const allTfs = sel.persistAcrossTf === true;
    return (
        <div
            data-testid="drawing-selection-toolbar"
            className="motion-popover-in absolute z-20 flex flex-nowrap items-center gap-0.5 whitespace-nowrap rounded-card border border-hairline bg-surface-panel px-1.5 py-1 shadow-elevated"
            style={{ left, top }}
        >
            {DRAW_COLORS.map(c => (
                <button
                    key={c}
                    type="button"
                    disabled={locked}
                    title={locked ? 'Unlock to restyle' : `Set color ${c}`}
                    aria-label={`Set drawing color ${c}`}
                    onClick={() => onPatch({ color: c })}
                    className={`h-3.5 w-3.5 rounded-full border transition-transform disabled:opacity-40 ${sel.color === c ? 'scale-110 border-zinc-100' : 'border-transparent hover:scale-105'}`}
                    style={{ backgroundColor: c }}
                />
            ))}
            <span className="mx-1 h-3.5 w-px bg-white/[0.10]" aria-hidden />
            <button
                type="button"
                disabled={locked}
                title={locked ? 'Unlock to restyle' : `Line width ${drawWidthOf(sel)}px — next weight`}
                aria-label={`Line width ${drawWidthOf(sel)} pixels`}
                onClick={() => onPatch({ width: nextDrawWidth(drawWidthOf(sel)) })}
                className="flex h-6 min-w-8 items-center justify-center rounded-control px-1 font-figure text-ui-dense text-zinc-300 hover:bg-white/[0.06] disabled:opacity-40"
            >{`${drawWidthOf(sel)}px`}</button>
            <button
                type="button"
                disabled={locked}
                title={locked ? 'Unlock to restyle' : sel.dash ? 'Solid line' : 'Dashed line'}
                aria-label={sel.dash ? 'Line style dashed' : 'Line style solid'}
                aria-pressed={sel.dash === true}
                onClick={() => onPatch({ dash: !sel.dash })}
                className="flex h-6 w-6 items-center justify-center rounded-control text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200 disabled:opacity-40"
            >
                <span aria-hidden className={`block w-4 ${sel.dash ? 'border-t-2 border-dashed border-current' : 'border-t-2 border-current'}`} />
            </button>
            <button
                type="button"
                disabled={locked}
                data-testid="selection-tf-toggle"
                title={allTfs ? 'Visible on All TFs — click to scope to <= created TF' : 'Visible on <= created TF — click to show on All TFs'}
                aria-label="Toggle timeframe visibility"
                aria-pressed={allTfs}
                onClick={() => onPatch({ persistAcrossTf: !allTfs })}
                className={`flex h-6 shrink-0 items-center justify-center whitespace-nowrap rounded-control px-1.5 font-figure text-ui-2xs transition-colors hover:bg-white/[0.06] disabled:opacity-40 ${
                    allTfs ? 'bg-white/[0.08] text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'
                }`}
            >
                {allTfs ? 'All TFs' : `≤ ${sel.createdOnTf ?? interval}`}
            </button>
            <span className="mx-1 h-3.5 w-px bg-white/[0.10]" aria-hidden />
            <button
                type="button"
                data-testid="selection-arm-watch-btn"
                title={`Arm price watch @ $${fmtChartPrice(sel.points[0].p)}`}
                aria-label="Arm price watch on selected drawing"
                onClick={() => onArmWatch(sel.points[0].p, sel.shortId ?? sel.label ?? sel.kind)}
                className="flex h-6 w-6 items-center justify-center rounded-control text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
            >
                <BellIcon className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
                type="button"
                data-testid="selection-ask-august-btn"
                title={`Ask August about ${sel.shortId ?? sel.kind}`}
                aria-label="Ask August about selected drawing"
                onClick={() => onAskAugust(sel.shortId ?? `${sel.kind} @ $${fmtChartPrice(sel.points[0].p)}`)}
                className="flex h-6 items-center gap-1 rounded-control px-1.5 font-figure text-ui-2xs text-zinc-300 transition-colors hover:bg-white/[0.06] hover:text-zinc-50"
            >
                <MessageSquare className="h-3 w-3" aria-hidden="true" />
                <span>Ask</span>
            </button>
            {isPositionBoxKind(sel.kind) && (() => {
                const boxReadout = computePositionBoxReadout(sel.kind, sel.points, sizing);
                if (!boxReadout) return null;
                const stageDisabled = planMode || !paperEnabled || boxReadout.inverted;
                const stageTitle = planMode
                    ? 'Disabled in Plan Mode (read-only)'
                    : !paperEnabled
                        ? 'Enable Paper Mode in Settings'
                        : boxReadout.inverted
                            ? 'Position geometry is inverted'
                            : `Stage Paper ${boxReadout.direction} @ $${fmtChartPrice(boxReadout.entry)}`;
                return (
                    <>
                        <span className="mx-1 h-3.5 w-px bg-white/[0.10]" aria-hidden />
                        <button
                            type="button"
                            data-testid="position-box-audit-btn"
                            title="Audit this position box with August"
                            onClick={() => onAskAugust(buildPositionBoxAuditPrompt(symbol, boxReadout, sel.shortId))}
                            className="flex h-6 shrink-0 items-center whitespace-nowrap rounded-control px-1.5 font-figure text-ui-2xs text-zinc-200 transition-colors hover:bg-white/[0.06] hover:text-zinc-50"
                        >
                            Audit
                        </button>
                        <button
                            type="button"
                            data-testid="position-box-stage-paper-btn"
                            disabled={stageDisabled}
                            title={stageTitle}
                            onClick={() => onStagePaper(sel)}
                            className={`flex h-6 shrink-0 items-center whitespace-nowrap rounded-control border border-hairline px-1.5 font-figure text-ui-2xs transition-colors hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40 ${
                                boxReadout.direction === 'Long' ? toneClass('positive') : toneClass('negative')
                            }`}
                        >
                            Stage Paper
                        </button>
                    </>
                );
            })()}
            <span className="mx-1 h-3.5 w-px bg-white/[0.10]" aria-hidden />
            <button
                type="button"
                title={locked ? 'Unlock drawing' : 'Lock drawing'}
                aria-label={locked ? 'Unlock drawing' : 'Lock drawing'}
                aria-pressed={locked}
                onClick={() => onPatch({ locked: !locked })}
                className={`flex h-6 w-6 items-center justify-center rounded-control transition-colors hover:bg-white/[0.06] ${locked ? 'text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'}`}
            >
                {locked ? <Lock className="h-3.5 w-3.5" aria-hidden /> : <Unlock className="h-3.5 w-3.5" aria-hidden />}
            </button>
            <button
                type="button"
                title={inspectorOpen ? 'Close exact-price inspector' : 'Exact-price inspector'}
                aria-label="Exact price inspector"
                aria-pressed={inspectorOpen}
                onClick={onToggleInspector}
                className={`flex h-6 w-6 items-center justify-center rounded-control transition-colors hover:bg-white/[0.06] ${inspectorOpen ? 'bg-white/[0.10] text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'}`}
            >
                <Target className="h-3.5 w-3.5" aria-hidden />
            </button>
            <button
                type="button"
                disabled={locked}
                title={locked ? 'Unlock to delete' : 'Delete drawing'}
                aria-label="Delete drawing"
                onClick={() => onDelete(sel.id)}
                className={`flex h-6 w-6 items-center justify-center rounded-control text-zinc-400 transition-colors ${TONE.negative.hoverSurface} ${TONE.negative.hoverText} disabled:opacity-40`}
            >
                <Trash2 className="h-3.5 w-3.5" aria-hidden />
            </button>
        </div>
    );
};
