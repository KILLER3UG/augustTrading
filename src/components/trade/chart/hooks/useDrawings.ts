import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import {
    createDrawingId, DRAW_WIDTH_DEFAULT, loadSessionDrawingsWithLegacy, type ChartDrawing,
} from '../../../../services/trade/chartDrawings';
import { allocateDrawingShortId, ensureStableShortIds } from '../../../../services/trade/chartGeometry';
import {
    bumpDrawingVersion, canRedoDrawing, canUndoDrawing, clearAgentDrawingsFromHistory, createDrawingHistory,
    pushDrawingSnapshot, redoDrawingState, syncDrawingHistoryPresent, undoDrawingState, type DrawingCommandHistory,
} from '../../../../services/trade/drawingCommandStack';
import { drawingsControl } from '../../../../services/trade/drawingsControl';
import type { ChartInterval } from '../../../../utils/chartIntervals';
import type { SyncPrimitive } from './useDrawingLayer';

type ListRef = React.RefObject<ChartDrawing[]>;

interface DrawingsInput {
    symbol: string;
    sessionId: string;
    interval: ChartInterval;
    drawings: ChartDrawing[];
    setDrawings: (next: ChartDrawing[]) => void;
    modelDrawings: ChartDrawing[];
    latest: {
        drawings: ListRef;
        modelDrawings: ListRef;
        selectedId: React.RefObject<string | null>;
        onDrawingsChange: React.RefObject<((drawings: ChartDrawing[]) => void) | undefined>;
        onReplaceModelDrawings: React.RefObject<((next: ChartDrawing[]) => void) | undefined>;
        onRemoveModelShape: React.RefObject<((id: string) => void) | undefined>;
        /** The live price, saved with each new drawing. */
        price: React.RefObject<number | null | undefined>;
    };
    syncPrimitive: SyncPrimitive;
    /** Drops the selection and closes the popover. */
    clearSelection: () => void;
    /** The same, when this drawing has it. */
    onRemoved: (id: string) => void;
}

/** Loads, changes and saves the drawings. The undo history covers the trader's and the model's together. */
export const useDrawings = ({
    symbol, sessionId, interval, drawings, setDrawings, modelDrawings, latest, syncPrimitive, clearSelection, onRemoved,
}: DrawingsInput) => {
    const historyRef = useRef<DrawingCommandHistory>(createDrawingHistory({ userDrawings: [], modelDrawings: [] }));
    const [undoState, setUndoState] = useState({ canUndo: false, canRedo: false });
    const setHistory = useCallback((next: DrawingCommandHistory): void => {
        historyRef.current = next;
        setUndoState({ canUndo: canUndoDrawing(next), canRedo: canRedoDrawing(next) });
    }, []);

    // `cancelled` stops a slow, older load from replacing a newer one.
    useEffect(() => {
        let cancelled = false;
        void loadSessionDrawingsWithLegacy(sessionId, symbol).then(list => {
            if (cancelled) return;
            const loaded = ensureStableShortIds(list.map(d => (d.origin ? d : { ...d, origin: 'user' as const })), symbol);
            setDrawings(loaded);
            // Tell the parent what was loaded, or the model keeps seeing the last chart's drawings. Not `publishUser`,
            // which would save them again.
            latest.onDrawingsChange.current?.(loaded);
            setHistory(createDrawingHistory({ userDrawings: loaded, modelDrawings: latest.modelDrawings.current }));
        });
        return () => { cancelled = true; };
    }, [symbol, sessionId, latest, setDrawings, setHistory]);

    // The model changed its drawings: keep undo in step.
    useEffect(() => {
        if (historyRef.current.present.modelDrawings === modelDrawings) return;
        historyRef.current = syncDrawingHistoryPresent(
            historyRef.current, { userDrawings: latest.drawings.current, modelDrawings },
        );
    }, [latest, modelDrawings]);

    /** Shows and saves the trader's drawings, without undo. */
    const publishUser = useCallback((next: ChartDrawing[]): void => {
        setDrawings(next);
        latest.drawings.current = next;
        drawingsControl('user', sessionId, symbol).replace(next);
        latest.onDrawingsChange.current?.(next);
        syncPrimitive();
    }, [symbol, sessionId, latest, setDrawings, syncPrimitive]);

    const publishModel = useCallback((next: ChartDrawing[]): void => {
        latest.modelDrawings.current = next;
        latest.onReplaceModelDrawings.current?.(next);
        syncPrimitive();
    }, [latest, syncPrimitive]);

    /** Change the drawings, with undo. */
    const commit = useCallback((nextUser: ChartDrawing[], nextModel?: ChartDrawing[]): void => {
        setHistory(pushDrawingSnapshot(historyRef.current, {
            userDrawings: nextUser, modelDrawings: nextModel ?? latest.modelDrawings.current,
        }));
        publishUser(nextUser);
        if (nextModel !== undefined) publishModel(nextModel);
    }, [latest, publishUser, publishModel, setHistory]);

    /** Change one drawing, whoever drew it. */
    const patch = useCallback((id: string, change: (d: ChartDrawing) => ChartDrawing): void => {
        const apply = (list: ChartDrawing[]): ChartDrawing[] =>
            list.map(d => (d.id === id ? bumpDrawingVersion(change(d)) : d));
        if (latest.modelDrawings.current.some(d => d.id === id)) {
            commit(latest.drawings.current, apply(latest.modelDrawings.current));
        } else {
            commit(apply(latest.drawings.current));
        }
    }, [latest, commit]);

    const add = useCallback((shape: Pick<ChartDrawing, 'kind' | 'points' | 'color' | 'label'>): ChartDrawing => {
        const created: ChartDrawing = {
            id: createDrawingId(),
            shortId: allocateDrawingShortId(symbol, [...latest.drawings.current, ...latest.modelDrawings.current]),
            origin: 'user',
            createdOnTf: interval,
            version: 1,
            ...shape,
            createdAt: Date.now(),
            drawnPrice: latest.price.current ?? undefined,
            width: DRAW_WIDTH_DEFAULT,
        };
        commit([...latest.drawings.current, created]);
        return created;
    }, [symbol, interval, latest, commit]);

    /** Without undo, because it runs at every key. */
    const rename = useCallback((id: string, label: string): void => {
        publishUser(latest.drawings.current.map(d => (
            d.id === id ? bumpDrawingVersion({ ...d, label: label.slice(0, 80) }) : d
        )));
    }, [latest, publishUser]);

    const goTo = useCallback((next: DrawingCommandHistory): void => {
        if (next === historyRef.current) return;
        setHistory(next);
        publishUser(next.present.userDrawings);
        publishModel(next.present.modelDrawings);
        clearSelection();
    }, [publishUser, publishModel, setHistory, clearSelection]);
    const undo = useCallback((): void => goTo(undoDrawingState(historyRef.current)), [goTo]);
    const redo = useCallback((): void => goTo(redoDrawingState(historyRef.current)), [goTo]);

    const clearAgent = useCallback((): void => {
        const { history, removedCount } = clearAgentDrawingsFromHistory(historyRef.current);
        if (removedCount > 0) goTo(history);
    }, [goTo]);

    const clearUser = useCallback((): void => {
        if (latest.drawings.current.length === 0) return;
        commit([], latest.modelDrawings.current);
        clearSelection();
    }, [latest, commit, clearSelection]);

    const clearAll = useCallback((): void => {
        if (latest.drawings.current.length === 0 && latest.modelDrawings.current.length === 0) return;
        commit([], []);
        clearSelection();
    }, [latest, commit, clearSelection]);

    const allLocked = useMemo(() => {
        const all = [...drawings, ...modelDrawings];
        return all.length > 0 && all.every(d => d.locked === true);
    }, [drawings, modelDrawings]);

    const toggleLockAll = useCallback((): void => {
        const apply = (list: ChartDrawing[]): ChartDrawing[] =>
            list.map(d => bumpDrawingVersion({ ...d, locked: !allLocked }));
        commit(apply(latest.drawings.current), apply(latest.modelDrawings.current));
    }, [allLocked, latest, commit]);

    /** A locked drawing must be unlocked first. */
    const remove = useCallback((id: string): void => {
        const user = latest.drawings.current;
        const model = latest.modelDrawings.current;
        const target = [...user, ...model].find(d => d.id === id);
        if (!target || target.locked === true) return;
        const without = (list: ChartDrawing[]): ChartDrawing[] =>
            (list.some(d => d.id === id) ? list.filter(d => d.id !== id) : list);
        const nextUser = without(user);
        const nextModel = without(model);
        if (nextModel !== model && !latest.onReplaceModelDrawings.current) {
            latest.onRemoveModelShape.current?.(id);
            if (nextUser !== user) commit(nextUser);
        } else {
            commit(nextUser, nextModel);
        }
        onRemoved(id);
    }, [latest, commit, onRemoved]);

    return {
        ...undoState, undo, redo, commit, patch, add, rename, remove, clearAgent, clearUser, clearAll, allLocked, toggleLockAll,
    };
};
