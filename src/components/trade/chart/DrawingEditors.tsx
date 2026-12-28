import React from 'react';
import { filterInteractiveDrawings, type DrawingVisibilityScope } from '../../../services/trade/chartDeckCore';
import type { ChartDrawing, DrawPoint } from '../../../services/trade/chartDrawings';
import type { PositionBoxSizing } from '../../../services/trade/positionHandleCore';
import type { ChartInterval } from '../../../utils/chartIntervals';
import { DrawingInspectorPopover } from '../DrawingInspectorPopover';
import type { ScreenXY } from '../drawingHitTest';
import { TextNoteEditor } from './ChartOverlays';
import { DrawingSelectionToolbar } from './DrawingSelectionToolbar';
import { askAugust } from './hooks/useChartActions';

export interface InspectorState { drawingId: string; x: number; y: number }
export interface TextEditState { id: string; x: number; y: number }

interface DrawingEditorsProps {
    drawings: ChartDrawing[];
    modelDrawings: ChartDrawing[];
    visibilityScope: DrawingVisibilityScope;
    selectedId: string | null;
    /** A drawing is being placed. */
    placing: boolean;
    inspector: InspectorState | null;
    setInspector: (next: InspectorState | null) => void;
    textEdit: TextEditState | null;
    setTextEdit: (next: TextEditState | null) => void;
    host: HTMLElement | null;
    toScreen: (p: DrawPoint) => ScreenXY | null;
    symbol: string;
    interval: ChartInterval;
    sizing: PositionBoxSizing;
    planMode: boolean;
    paperEnabled: boolean;
    onPatch: (id: string, change: (d: ChartDrawing) => ChartDrawing) => void;
    onRename: (id: string, text: string) => void;
    onDelete: (id: string) => void;
    onArmWatch: (price: number, note?: string) => void;
    onStagePaper: (box: ChartDrawing) => void;
}

/** What opens next to a drawing: the toolbar of the selected one, the popover for exact prices, and the note field. */
export const DrawingEditors: React.FC<DrawingEditorsProps> = ({
    drawings, modelDrawings, visibilityScope, selectedId, placing, inspector, setInspector, textEdit, setTextEdit, host,
    toScreen, symbol, interval, sizing, planMode, paperEnabled, onPatch, onRename, onDelete, onArmWatch, onStagePaper,
}) => {
    const selected = selectedId && !placing && !textEdit
        ? filterInteractiveDrawings({ userDrawings: drawings, modelDrawings, visibilityScope, activeTf: interval })
            .find(d => d.id === selectedId)
        : undefined;
    const selectedAt = selected?.points[0] ? toScreen(selected.points[0]) : null;
    const inspected = inspector ? [...drawings, ...modelDrawings].find(d => d.id === inspector.drawingId) : undefined;
    const isInspected = selected !== undefined && inspector?.drawingId === selected.id;

    return (
        <>
            {selected && selectedAt && (
                <DrawingSelectionToolbar
                    drawing={selected}
                    anchor={selectedAt}
                    hostWidth={host?.clientWidth ?? 600}
                    symbol={symbol}
                    interval={interval}
                    sizing={sizing}
                    planMode={planMode}
                    paperEnabled={paperEnabled}
                    inspectorOpen={isInspected}
                    onPatch={fields => onPatch(selected.id, d => ({ ...d, ...fields }))}
                    onArmWatch={onArmWatch}
                    onAskAugust={askAugust}
                    onStagePaper={onStagePaper}
                    onToggleInspector={() => setInspector(isInspected ? null : { drawingId: selected.id, ...selectedAt })}
                    onDelete={onDelete}
                />
            )}
            {inspector && inspected && (
                <DrawingInspectorPopover
                    key={`${inspected.id}:${inspected.version ?? 1}`}
                    drawing={inspected}
                    anchorX={inspector.x}
                    anchorY={inspector.y}
                    containerWidth={host?.clientWidth ?? 640}
                    containerHeight={host?.clientHeight ?? 420}
                    onApply={updated => { onPatch(updated.id, () => updated); setInspector(null); }}
                    onDelete={onDelete}
                    onClose={() => setInspector(null)}
                />
            )}
            {textEdit && (
                <TextNoteEditor
                    at={textEdit}
                    text={drawings.find(d => d.id === textEdit.id)?.label ?? ''}
                    hostWidth={host?.clientWidth ?? 400}
                    onChange={text => onRename(textEdit.id, text)}
                    onDone={() => setTextEdit(null)}
                    onCancel={() => { onDelete(textEdit.id); setTextEdit(null); }}
                />
            )}
        </>
    );
};
