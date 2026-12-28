import { useCallback } from 'react';
import type React from 'react';
import { submitPaperOrder } from '../../../../services/paper/PaperBrokerService';
import type { ChartDrawing } from '../../../../services/trade/chartDrawings';
import { computeAtr14 } from '../../../../services/trade/chartGeometry';
import { isPositionBoxKind } from '../../../../services/trade/positionBoxMath';
import { computePositionBoxReadout, type PositionBoxSizing } from '../../../../services/trade/positionHandleCore';
import * as watchService from '../../../../services/trade/watchService';
import { fmtChartPrice } from '../../../../utils/axisPriceFormat';
import { chartPaperLimit, placeChartPaperLimit } from '../../chartPaperLimit';
import type { ChartRefs } from './useChartRefs';

interface ActionsInput {
    refs: ChartRefs;
    symbol: string;
    sessionId: string;
    /** The mark price, or the last trade without one. */
    price: number | null;
    planMode: boolean;
    paperEnabled: boolean;
    sizingRef: React.RefObject<PositionBoxSizing>;
    showNotice: (message: string) => void;
}

interface Receipt { ok: boolean; reason?: string; error?: string }

/** Puts text into the message box. */
export const askAugust = (text: string): void => {
    window.dispatchEvent(new CustomEvent('august:composer-inject', { detail: { text, focus: true } }));
};

/** Adds a picture to the message being written. */
export const attachPng = (dataUrl: string | null, name: string): void => {
    if (dataUrl) window.dispatchEvent(new CustomEvent('august:composer-attach-png', { detail: { dataUrl, name } }));
};

/** Alarms and paper orders from the chart. None of them sends a real order. */
export const useChartActions = ({
    refs, symbol, sessionId, price: livePrice, planMode, paperEnabled, sizingRef, showNotice,
}: ActionsInput) => {
    const armWatch = useCallback((price: number, notePrefix = 'Chart level'): void => {
        const armed = watchService.armLevelWatch({
            symbol,
            price,
            liveMark: livePrice,
            note: `${notePrefix} @ $${fmtChartPrice(price)}`,
            sid: sessionId,
        });
        if (!armed) return;
        const level = `${armed.condition} $${fmtChartPrice(price)}`;
        showNotice(armed.result === 'armed'
            ? `Watch armed: ${symbol.replace(/USDT$/i, '')} ${level}`
            : `Watch refused — mark already ${level}`);
    }, [symbol, sessionId, livePrice, showNotice]);

    /** Says why when it isn't. */
    const paperAllowed = useCallback((): boolean => {
        if (planMode) showNotice('Blocked in Plan Mode (read-only) — toggle Plan Mode off to stage paper orders');
        else if (!paperEnabled) showNotice('Paper Mode is off — enable Paper Mode in Settings');
        return !planMode && paperEnabled;
    }, [planMode, paperEnabled, showNotice]);

    const showReceipt = useCallback((receipt: Receipt, success: string): void => {
        showNotice(receipt.ok ? success : `Paper refused: ${receipt.reason ?? receipt.error ?? 'blocked'}`);
    }, [showNotice]);

    const stagePaperLimit = useCallback(async (price: number, side: 'long' | 'short'): Promise<void> => {
        if (!paperAllowed()) return;
        const atr = computeAtr14(refs.rows.current.slice(-200));
        const { receipt, cut } = await placeChartPaperLimit(chartPaperLimit(symbol, price, side, atr, sizingRef.current));
        showReceipt(receipt, `Staged Paper Limit ${side.toUpperCase()} @ $${fmtChartPrice(price)}${cut}`);
    }, [refs, paperAllowed, symbol, sizingRef, showReceipt]);

    /** A paper order from a position box on the chart. */
    const stagePaperBox = useCallback(async (box: ChartDrawing): Promise<void> => {
        if (!isPositionBoxKind(box.kind) || !paperAllowed()) return;
        const { riskPercent, leverage } = sizingRef.current;
        const readout = computePositionBoxReadout(box.kind, box.points, sizingRef.current);
        if (!readout || readout.inverted) {
            showNotice('Position box geometry is inverted — adjust SL/TP before staging');
            return;
        }
        const { direction, entry, stopLoss, takeProfit, netRR } = readout;
        const receipt = await submitPaperOrder({
            action: 'open_limit',
            symbol,
            side: direction === 'Long' ? 'long' : 'short',
            entry_price: entry,
            stop_loss: stopLoss,
            take_profits: [takeProfit],
            risk_pct: riskPercent,
            leverage,
            thesis: `Position box ${box.shortId ?? ''} (${direction} Net ${netRR.toFixed(2)}R)`.trim(),
        });
        showReceipt(receipt, `Staged Paper ${direction} @ $${fmtChartPrice(entry)} (SL $${fmtChartPrice(stopLoss)})`);
    }, [paperAllowed, sizingRef, symbol, showNotice, showReceipt]);

    return { armWatch, stagePaperLimit, stagePaperBox };
};
