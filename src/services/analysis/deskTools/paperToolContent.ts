/**
 * paperToolContent — what a seat reads back from the two paper tools.
 *
 * Both results have a small budget, and an open position or a fill that falls
 * off the end is the dangerous kind of cut. So the text is compact, long
 * decimals are rounded (a seat closes by id, never by quantity), internal
 * bookkeeping stays in the store, and written reasons ride beside the trades.
 * What gives way when it still overflows: clipToolResult.ts › GIVE_WAY.
 */
import type { PaperAccountView, PaperEvent, PaperReceipt } from '../../paper/paperCore';

const SIGNIFICANT_DIGITS = 9;

const compact = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'number' && !Number.isInteger(v) ? Number(v.toPrecision(SIGNIFICANT_DIGITS)) : v);

const without = <T extends object>(row: T, ...keys: string[]): Partial<T> =>
    Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key))) as Partial<T>;

/** The item just touched leads, so a halved list never loses it. */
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

/** One funding line per position: a trade closed after days with August shut
 *  settles every 8h slot at once, and those lines buried the close itself. */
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

/** The receipt keeps the account summary; reasons and risk limits stay in
 *  `paper_account`, and the text says so. */
export const paperOrderContent = (receipt: Omit<PaperReceipt, 'account'>): string => compact({
    ...receipt,
    ...(receipt.events ? { events: mergeFunding(receipt.events) } : {}),
    ...(receipt.settlements ? { settlements: receipt.settlements.map(s => without(s, 'thesis')) } : {}),
    ...(receipt.view ? {
        view: { ...without(receipt.view, 'openPositions', 'pendingOrders', 'riskLimits'), more: 'reasons and risk limits: paper_account' },
        ...lists(receipt.view, receipt),
    } : {}),
});
