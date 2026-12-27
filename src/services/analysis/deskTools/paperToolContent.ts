import type { PaperAccountView, PaperEvent, PaperReceipt } from '../../paper/paperCore';

/**
 * What the model reads back from the two paper trading tools. It is kept short, because an open position that is cut
 * off is one the model doesn't know about. `GIVE_WAY` in `clipToolResult.ts` says what goes first when it is too long.
 */

/** Enough to read. Positions are closed by id, so no order depends on the exact number. */
const SIGNIFICANT_DIGITS = 9;

const compact = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'number' && !Number.isInteger(v) ? Number(v.toPrecision(SIGNIFICANT_DIGITS)) : v);

const without = <T extends object>(row: T, ...keys: string[]): Partial<T> =>
    Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key))) as Partial<T>;

/** Puts the changed row first, so that it stays when the list is shortened. */
const touchedFirst = <T extends { id: string }>(rows: readonly T[], id: string | undefined): T[] =>
    [...rows].sort((a, b) => Number(b.id === id) - Number(a.id === id));

const lists = (view: PaperAccountView, receipt?: Pick<PaperReceipt, 'positionId' | 'orderId'>) => ({
    openPositions: touchedFirst(view.openPositions, receipt?.positionId).map(p => without(p, 'lastFundingSlotMs', 'thesis')),
    pendingOrders: touchedFirst(view.pendingOrders, receipt?.orderId).map(o => without(o, 'thesis')),
});

export const paperAccountContent = (
    view: PaperAccountView,
    recentTrades?: ReadonlyArray<Record<string, unknown>>,
): string => {
    const reasons = Object.fromEntries([...view.openPositions, ...view.pendingOrders]
        .flatMap(row => row.thesis ? [[row.id, row.thesis]] : []));
    return compact({
        ok: true, kind: 'paper_account', ...view, ...lists(view),
        ...(recentTrades && recentTrades.length > 0 ? { recentTrades } : {}),
        ...(Object.keys(reasons).length > 0 ? { reasons } : {}),
    });
};

/** One funding line per position. After days with August closed there would be one per 8 hours, burying the rest. */
const mergeFunding = (events: readonly PaperEvent[]): PaperEvent[] => {
    const merged: PaperEvent[] = events.filter(e => e.type !== 'funding');
    const funding = events.filter(e => e.type === 'funding');
    for (const id of new Set(funding.map(e => e.positionId))) {
        const slots = funding.filter(e => e.positionId === id);
        const last = slots[slots.length - 1]!;
        if (slots.length === 1) { merged.push(last); continue; }
        const paid = slots.reduce((sum, e) => sum + (e.amountUsd ?? 0), 0);
        merged.push({
            ...last, amountUsd: paid,
            line: `Paper funding ${last.symbol} · ${slots.length} slots · ${paid < 0 ? 'received' : 'paid'} $${Math.abs(paid).toFixed(2)} in total`,
        });
    }
    return merged;
};

/** Leaves out the reasons and risk limits, and says that `paper_account` has them. */
export const paperOrderContent = (receipt: Omit<PaperReceipt, 'account'>): string => compact({
    ...receipt,
    ...(receipt.events ? { events: mergeFunding(receipt.events) } : {}),
    ...(receipt.settlements ? { settlements: receipt.settlements.map(s => without(s, 'thesis')) } : {}),
    ...(receipt.view ? {
        view: { ...without(receipt.view, 'openPositions', 'pendingOrders', 'riskLimits'), more: 'reasons and risk limits: paper_account' },
        ...lists(receipt.view, receipt),
    } : {}),
});
