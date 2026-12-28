import { useCallback, useRef } from 'react';
import type { MessageLevelLines } from '../../../services/trade/keyLevels';
import { liveMarkForSymbol } from '../../../services/trade/symbolMark';
import type { TranscriptActions } from '../transcript/transcriptActions';
import type { TradeChatPanelProps } from './chatPanelProps';

interface ChartLink {
    getMark: TranscriptActions['getMark'];
    showCardLevels: TranscriptActions['onChatLevels'];
}

/** The live price from the chart, and the lines that a card puts on it. */
export const useChartLink = (
    getChartSnapshot: TradeChatPanelProps['getChartSnapshot'],
    onChatLevelsChange: TradeChatPanelProps['onChatLevelsChange'],
): ChartLink => {
    /** With a symbol it answers for that coin only, or null: never the price of the coin on screen. */
    const getMark = useCallback((forSymbol?: string): number | null => {
        const chart = getChartSnapshot?.() ?? null;
        if (forSymbol) return liveMarkForSymbol(forSymbol, chart);
        const mark = chart?.markPrice;
        return typeof mark === 'number' && Number.isFinite(mark) && mark > 0 ? mark : null;
    }, [getChartSnapshot]);

    /** The card whose lines are on the chart. Only that card may clear them, so an older card leaving the screen does
     *  not wipe the lines of a newer one. */
    const ownerRef = useRef<string | null>(null);
    const showCardLevels = useCallback((payload: MessageLevelLines | null, ownerId?: string): void => {
        if (!payload && ownerId && ownerRef.current !== ownerId) return;
        ownerRef.current = payload ? ownerId ?? null : null;
        onChatLevelsChange?.(payload);
    }, [onChatLevelsChange]);

    return { getMark, showCardLevels };
};
