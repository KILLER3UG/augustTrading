import type { PaperAccount } from '../../../services/paper/paperCore';
import type { ChartDrawing } from '../../../services/trade/chartDrawings';
import {
    paperEntryDrawingId,
    paperLimitDrawingId,
    paperSlDrawingId,
    paperTpDrawingId,
} from '../../../services/trade/positionHandleCore';

const PAPER_ENTRY_COLOR = '#f4f1ea';
const PAPER_TP_COLOR = '#10b981';
const PAPER_SL_COLOR = '#f43f5e';
const PAPER_LEVEL_COLOR = '#a1a1aa';

/** Lines for the open paper positions and waiting orders. Their ids name the position and level, which is what
 *  makes the stop and target draggable. */
export const paperDrawingsFromAccount = (
    account: Pick<PaperAccount, 'positions' | 'pendingOrders'> | null | undefined,
    symbol?: string,
    nowMs: number = Date.now(),
): ChartDrawing[] => {
    if (!account) return [];
    const targetSymbol = typeof symbol === 'string' && symbol.trim() ? symbol.trim().toUpperCase() : null;
    const out: ChartDrawing[] = [];
    const t = nowMs / 1000;
    const add = (id: string, price: number, label: string, color: string): void => {
        if (!Number.isFinite(price) || price <= 0) return;
        out.push({
            id,
            kind: 'hline',
            points: [{ t, p: price }],
            color,
            createdAt: nowMs,
            label,
            persistAcrossTf: true,
        });
    };
    for (const position of account.positions ?? []) {
        if (targetSymbol && position.symbol.toUpperCase() !== targetSymbol) continue;
        add(paperEntryDrawingId(position.id), position.entryPrice, `PAPER ${position.side === 'short' ? 'SHORT' : 'LONG'}`, PAPER_ENTRY_COLOR);
        add(paperSlDrawingId(position.id), position.stopLoss, 'SL', PAPER_SL_COLOR);
        (position.takeProfits ?? []).forEach((tp, i) => add(paperTpDrawingId(position.id, i), tp, `TP${i + 1}`, PAPER_TP_COLOR));
    }
    for (const order of account.pendingOrders ?? []) {
        if (targetSymbol && order.symbol.toUpperCase() !== targetSymbol) continue;
        add(paperLimitDrawingId(order.id), order.limitPrice, 'LIMIT', PAPER_LEVEL_COLOR);
    }
    return out;
};
