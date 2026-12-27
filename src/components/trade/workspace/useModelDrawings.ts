/** What the model drew on the chart, saved for each chat and coin. */

import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { flushDrawings, loadSessionModelDrawings, type ChartDrawing } from '../../../services/trade/chartDrawings';
import * as chatStore from '../../../services/trade/chatStore';
import { capDrawings, drawingsControl } from '../../../services/trade/drawingsControl';
import type { PanelTurnContext } from '../../../services/trade/panelToolExecutor';
import type { ChartHandle } from '../chart/chartTypes';

interface ModelDrawingsInputs {
    symbol: string;
    activeId: string;
    symbolRef: React.RefObject<string>;
    chartHandleRef: React.RefObject<ChartHandle | null>;
}

export const useModelDrawings = ({ symbol, activeId, symbolRef, chartHandleRef }: ModelDrawingsInputs) => {
    const [modelDrawings, setModelDrawings] = useState<ChartDrawing[]>([]);
    /** The chat and coin this page is on, set when a switch starts. A drawing for any other goes straight to
     *  that one's saved list. */
    const loadedBucketRef = useRef('');
    // The chat and coin the drawings on screen were loaded for, set when the load ends. Saving checks it, so a
    // switch never writes one coin's drawings under another.
    const drawingsClaimedRef = useRef('');

    useEffect(() => {
        // Save what is still waiting before switching.
        void flushDrawings();
        // `cancelled` makes a quick second switch win.
        loadedBucketRef.current = `${activeId}:${symbol}`;
        let cancelled = false;
        const load = async (): Promise<void> => {
            const list = await loadSessionModelDrawings(activeId, symbol);
            if (!cancelled) {
                setModelDrawings(list);
                drawingsClaimedRef.current = `${activeId}:${symbol}`;
            }
        };
        void load();
        return () => { cancelled = true; };
    }, [symbol, activeId]);

    // The background upkeep changed the saved list.
    useEffect(() => {
        const reload = (): void => {
            const sid = activeId;
            if (!sid) return;
            void loadSessionModelDrawings(sid, symbol).then(list => {
                setModelDrawings(list);
                drawingsClaimedRef.current = `${sid}:${symbol}`;
            });
        };
        window.addEventListener('august:agent-drawings-changed', reload);
        return () => window.removeEventListener('august:agent-drawings-changed', reload);
    }, [symbol, activeId]);

    // Save on every change. Not on a coin switch, which loads a different list.
    useEffect(() => {
        const sid = chatStore.getActiveId();
        if (sid && drawingsClaimedRef.current === `${sid}:${symbolRef.current}`) {
            drawingsControl('model', sid, symbolRef.current).replace(modelDrawings);
        }
    }, [modelDrawings]);

    /** Whether the turn belongs to the chat and coin on screen. */
    const isViewTurn = (turn?: PanelTurnContext): boolean =>
        !turn || (turn.sid === chatStore.getActiveId() && turn.symbol === symbolRef.current
            && loadedBucketRef.current === `${turn.sid}:${turn.symbol}`);
    const addModelDrawings = useCallback((drawings: ChartDrawing[], turn?: PanelTurnContext): void => {
        const sid = turn?.sid ?? chatStore.getActiveId();
        const fallbackSym = (turn?.symbol ?? symbolRef.current).trim().toUpperCase();
        const viewSym = symbolRef.current.trim().toUpperCase();
        const forView: ChartDrawing[] = [];
        const offViewBySym = new Map<string, ChartDrawing[]>();
        for (const d of drawings) {
            const targetSym = d.symbol?.trim().toUpperCase() || fallbackSym;
            const onCurrentView = sid === chatStore.getActiveId()
                && targetSym === viewSym
                && loadedBucketRef.current === `${sid}:${symbolRef.current}`;
            if (onCurrentView) {
                forView.push(d);
            } else {
                const list = offViewBySym.get(targetSym) ?? [];
                list.push(d);
                offViewBySym.set(targetSym, list);
            }
        }
        if (forView.length > 0) {
            setModelDrawings(prev => capDrawings([...prev, ...forView]));
        }
        for (const [targetSym, list] of offViewBySym.entries()) {
            drawingsControl('model', sid, targetSym).add(list);
        }
    }, []);
    const clearModelDrawings = useCallback((turn?: PanelTurnContext): void => {
        if (isViewTurn(turn)) {
            setModelDrawings([]);
            return;
        }
        const t = turn as PanelTurnContext;
        drawingsControl('model', t.sid, t.symbol).clear();
    }, []);
    const removeModelShape = useCallback((id: string): void => {
        setModelDrawings(prev => prev.filter(d => d.id !== id));
    }, []);
    const clearAllDrawings = useCallback((turn?: PanelTurnContext): void => {
        if (isViewTurn(turn)) {
            setModelDrawings([]);
            chartHandleRef.current?.clearUserDrawings();
            return;
        }
        // Not on screen: clear only the model's drawings. The trader's stay.
        const t = turn as PanelTurnContext;
        drawingsControl('model', t.sid, t.symbol).clear();
    }, []);

    return { modelDrawings, setModelDrawings, addModelDrawings, clearModelDrawings, clearAllDrawings, removeModelShape };
};
