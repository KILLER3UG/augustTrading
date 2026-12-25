/**
 * paperNotes — what a paper trade was and why, saved with the trade itself: the
 * strategy, the reason, the plan as first placed, every later change, how far
 * price ran each way, and the lesson. The broker's numbers stay the broker's;
 * nothing here touches a price, a size or the wallet.
 */
import type { PaperAccount, PaperOrderInput, PaperPendingOrder, PaperPosition } from './paperCore';

export interface PaperTradePlan { entry: number; stopLoss: number; takeProfits: number[]; qty: number; riskUsd: number }
export interface PaperTradeNotes {
    /** The setup in plain words: "Trendline retest", "Sweep and reclaim". */
    strategy?: string;
    timeframe?: string;
    /** What supported it and what spoke against it, with samples. */
    evidence?: string;
    /** What would have called the trade off. */
    cancelIf?: string;
    /** What the finished trade taught. */
    lesson?: string;
    /** 'trader', 'August' or the outside agent's name. */
    openedBy?: string;
    orderType?: 'market' | 'limit';
    placedAt?: number;
    /** The plan as first placed: the live position forgets filled targets and old stops. */
    plan?: PaperTradePlan;
    changes?: Array<{ at: number; stopLoss: number; takeProfits: number[] }>;
    /** Highest and lowest price while it was open, from public candles. */
    move?: { high: number; low: number };
}

const TEXT_FIELDS = ['strategy', 'timeframe', 'evidence', 'cancelIf', 'lesson', 'openedBy'] as const;
const MAX_TEXT = 4_000;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const nums = (v: unknown): number[] => (Array.isArray(v) ? v.filter(isNum) : []);
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);

/** Read stored notes field by field: a damaged field is dropped, never the trade. */
export const readPaperNotes = (raw: unknown): { notes?: PaperTradeNotes } => {
    const r = rec(raw);
    if (!r) return {};
    const notes: PaperTradeNotes = {};
    for (const key of TEXT_FIELDS) {
        const text = typeof r[key] === 'string' ? (r[key] as string).trim().slice(0, MAX_TEXT) : '';
        if (text) notes[key] = text;
    }
    if (r.orderType === 'market' || r.orderType === 'limit') notes.orderType = r.orderType;
    if (isNum(r.placedAt)) notes.placedAt = r.placedAt;
    const plan = rec(r.plan);
    if (plan && isNum(plan.entry) && isNum(plan.stopLoss) && isNum(plan.qty) && isNum(plan.riskUsd)) {
        notes.plan = { entry: plan.entry, stopLoss: plan.stopLoss, takeProfits: nums(plan.takeProfits), qty: plan.qty, riskUsd: plan.riskUsd };
    }
    const changes = (Array.isArray(r.changes) ? r.changes : []).map(rec)
        .flatMap(c => (c && isNum(c.at) && isNum(c.stopLoss) ? [{ at: c.at, stopLoss: c.stopLoss, takeProfits: nums(c.takeProfits) }] : []));
    if (changes.length > 0) notes.changes = changes;
    const move = rec(r.move);
    if (move && isNum(move.high) && isNum(move.low)) notes.move = { high: move.high, low: move.low };
    return Object.keys(notes).length > 0 ? { notes } : {};
};

/** The notes, reason and playbook an order hands to the position and every exit. */
export const carryNotes = (from: { notes?: PaperTradeNotes; thesis?: string; skillSlug?: string }): Pick<PaperPosition, 'notes' | 'thesis' | 'skillSlug'> => ({
    ...(from.skillSlug ? { skillSlug: from.skillSlug } : {}),
    ...(from.thesis ? { thesis: from.thesis } : {}),
    ...(from.notes ? { notes: from.notes } : {}),
});

/** The first page of a trade's record, written when the order is placed. */
export const openingNotes = (input: PaperOrderInput, plan: PaperTradePlan, nowMs: number): ReturnType<typeof carryNotes> => carryNotes({
    skillSlug: input.skill_slug,
    thesis: input.thesis,
    ...readPaperNotes({
        openedBy: 'trader', ...input.notes, plan, placedAt: nowMs, orderType: input.action === 'open_limit' ? 'limit' : 'market',
    }),
});

/** A moved stop or target joins the record; the first plan stays as it was. */
export const withChange = (position: PaperPosition, nowMs: number): Pick<PaperPosition, 'notes'> => ({
    notes: {
        ...position.notes,
        changes: [...(position.notes?.changes ?? []), { at: nowMs, stopLoss: position.stopLoss, takeProfits: [...position.takeProfits] }],
    },
});

/**
 * Add to the record of a waiting, open or finished trade. Words only, and only
 * into blanks: the reason a trade was taken cannot be rewritten once its result
 * is known. The lesson is the one field that may be written again. Returns the
 * next account, or null when no trade has that id.
 */
export const annotatePaperTrade = (account: PaperAccount, input: PaperOrderInput): PaperAccount | null => {
    const added = readPaperNotes(input.notes).notes ?? {};
    const thesis = input.thesis?.trim();
    let found = false;
    const add = <T extends Pick<PaperPosition | PaperPendingOrder, 'notes' | 'thesis'>>(rows: T[], idOf: (row: T) => string, id?: string): T[] =>
        rows.map(row => {
            if (!id || idOf(row) !== id) return row;
            found = true;
            const notes = { ...added, ...row.notes, ...(added.lesson ? { lesson: added.lesson } : {}) };
            return { ...row, ...(thesis && !row.thesis ? { thesis } : {}), notes };
        });
    const next: PaperAccount = {
        ...account,
        positions: add(account.positions, p => p.id, input.position_id),
        closedTrades: add(account.closedTrades, t => t.positionId, input.position_id),
        ...(account.pastTrades ? { pastTrades: add(account.pastTrades, t => t.positionId, input.position_id) } : {}),
        pendingOrders: add(account.pendingOrders, o => o.id, input.order_id),
    };
    return found ? next : null;
};

const TOOL_FIELDS: ReadonlyArray<readonly [string, typeof TEXT_FIELDS[number]]> = [
    ['strategy', 'strategy'], ['timeframe', 'timeframe'], ['evidence', 'evidence'], ['cancel_if', 'cancelIf'], ['lesson', 'lesson'],
];

/** What an agent wrote about its trade, with who it was. */
export const notesFromTool = (args: Record<string, unknown>, sessionId?: string | null): { notes?: PaperTradeNotes } => {
    const opening = args.action === 'open_market' || args.action === 'open_limit';
    return readPaperNotes({
        ...Object.fromEntries(TOOL_FIELDS.map(([from, to]) => [to, args[from]])),
        ...(opening ? { openedBy: sessionId?.startsWith('agent:') ? sessionId.slice('agent:'.length) : 'August' } : {}),
    });
};

/** An agent's order without a named strategy and a reason would leave a trade
 *  nobody can learn from, so it is refused before anything is placed. */
export const undocumentedOrder = (args: Record<string, unknown>): { ok: false; error: string; reason: string; account?: undefined } | null => {
    if (args.action !== 'open_market' && args.action !== 'open_limit') return null;
    const missing = ['strategy', 'thesis'].filter(key => typeof args[key] !== 'string' || !(args[key] as string).trim());
    if (missing.length === 0) return null;
    return {
        ok: false, error: 'undocumented_order',
        reason: `every paper trade is documented: add ${missing.join(' and ')} (strategy = the setup's name, thesis = why this trade, here, now)`,
    };
};
