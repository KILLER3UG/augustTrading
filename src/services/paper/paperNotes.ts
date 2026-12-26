/**
 * paperNotes — what a paper trade was and why, saved with the trade itself: the
 * strategy, the reason, the plan as first placed, every later change, how far
 * price ran each way, who opened/closed it, and the lesson.
 *
 * Integrity rules:
 * - Pre-trade fields (`strategy`, `timeframe`, `evidence`, `cancelIf`, `thesis`)
 *   added via `annotate` AFTER any exit has closed are recorded in `postHocFields`
 *   so hindsight notes never masquerade as the original pre-trade plan.
 * - `annotate` only fills blanks (except `lesson`, which may be updated) and
 *   reports `changed: false` when nothing actually changed.
 * - Resetting the paper account archives only FINISHED trades (never partial
 *   slices of positions that were still open at reset time).
 */
import type {
    PaperAccount,
    PaperOrderInput,
    PaperPendingOrder,
    PaperPosition,
    PaperSettledTrade,
} from './paperCore';
import { sanitizeIndicatorSnapshot } from './paperIndicatorAttribution';

export interface PaperTradePlan {
    entry: number;
    stopLoss: number;
    takeProfits: number[];
    qty: number;
    riskUsd: number;
}

export interface PaperPriceMove {
    high: number;
    low: number;
    /** 'ticks' covers the full hold; 'candles' reflects complete bars inside [openedAt, closedAt]. */
    source?: 'ticks' | 'candles';
    interval?: string;
    /** True when boundary entry/exit bars were excluded from a candle-only read. */
    partial?: boolean;
}

export type PostHocField = 'strategy' | 'timeframe' | 'evidence' | 'cancelIf' | 'thesis';

export interface ProfitFadeRule {
    activateAtR: number;
    givebackPct: number;
    closePct?: number;
}

export interface CandleInvalidationRule {
    interval: '5m' | '15m' | '1h' | '4h';
    direction: 'below' | 'above';
    price: number;
    closePct?: number;
    /** Timestamp when this rule was armed; bars closing before `armedAt` never trigger it. */
    armedAt?: number;
}

export interface PaperEarlyExitConfig {
    profitFade?: ProfitFadeRule;
    candleInvalidation?: CandleInvalidationRule;
}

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
    /** Who executed a manual/early close: 'trader', 'August', 'early_exit_rule', or an agent's name. */
    closedBy?: string;
    /** Why a trade was closed early (profit fade, invalidation, etc.). */
    closeReason?: string;
    orderType?: 'market' | 'limit';
    placedAt?: number;
    /** The plan as first placed: the live position forgets filled targets and old stops. */
    plan?: PaperTradePlan;
    changes?: Array<{ at: number; stopLoss: number; takeProfits: number[] }>;
    /** Highest and lowest price while it was open. */
    move?: PaperPriceMove;
    /** Deterministic early-exit rules (profit-fade protection / closed-candle invalidation). */
    earlyExit?: PaperEarlyExitConfig;
    /** Pre-trade fields filled via annotate AFTER a trade already had a closed exit. */
    postHocFields?: PostHocField[];
}

const TEXT_FIELDS = [
    'strategy', 'timeframe', 'evidence', 'cancelIf', 'lesson', 'openedBy', 'closedBy', 'closeReason',
] as const;
const PRE_TRADE_NOTE_FIELDS: readonly Exclude<PostHocField, 'thesis'>[] = [
    'strategy', 'timeframe', 'evidence', 'cancelIf',
];
const VALID_POST_HOC = new Set<string>(['strategy', 'timeframe', 'evidence', 'cancelIf', 'thesis']);
const VALID_EARLY_INTERVALS = new Set<string>(['5m', '15m', '1h', '4h']);
const MAX_TEXT = 4_000;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const nums = (v: unknown): number[] => (Array.isArray(v) ? v.filter(isNum) : []);
const rec = (v: unknown): Record<string, unknown> | null =>
    (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);

export const readEarlyExitConfig = (raw: unknown): PaperEarlyExitConfig | undefined => {
    const r = rec(raw);
    if (!r) return undefined;
    const out: PaperEarlyExitConfig = {};
    const pf = rec(r.profitFade ?? r.profit_fade);
    if (pf) {
        const activateAtR = pf.activateAtR ?? pf.activate_at_r;
        const givebackPct = pf.givebackPct ?? pf.giveback_pct;
        const closePct = pf.closePct ?? pf.close_pct;
        if (isNum(activateAtR) && activateAtR > 0 && isNum(givebackPct) && givebackPct >= 5 && givebackPct <= 95) {
            out.profitFade = { activateAtR, givebackPct, ...(isNum(closePct) && closePct >= 1 && closePct <= 100 ? { closePct } : {}) };
        }
    }
    const ci = rec(r.candleInvalidation ?? r.candle_invalidation);
    if (ci) {
        const interval = typeof ci.interval === 'string' ? ci.interval.trim() : '';
        const direction = ci.direction === 'below' || ci.direction === 'above' ? ci.direction : null;
        const price = ci.price;
        const closePct = ci.closePct ?? ci.close_pct;
        const armedAt = ci.armedAt;
        if (VALID_EARLY_INTERVALS.has(interval) && direction && isNum(price) && price > 0) {
            out.candleInvalidation = {
                interval: interval as CandleInvalidationRule['interval'],
                direction,
                price,
                ...(isNum(closePct) && closePct >= 1 && closePct <= 100 ? { closePct } : {}),
                ...(isNum(armedAt) && armedAt > 0 ? { armedAt } : {}),
            };
        }
    }
    return out.profitFade || out.candleInvalidation ? out : undefined;
};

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
        notes.plan = {
            entry: plan.entry,
            stopLoss: plan.stopLoss,
            takeProfits: nums(plan.takeProfits),
            qty: plan.qty,
            riskUsd: plan.riskUsd,
        };
    }
    const changes = (Array.isArray(r.changes) ? r.changes : []).map(rec)
        .flatMap(c => (c && isNum(c.at) && isNum(c.stopLoss)
            ? [{ at: c.at, stopLoss: c.stopLoss, takeProfits: nums(c.takeProfits) }]
            : []));
    if (changes.length > 0) notes.changes = changes;
    const move = rec(r.move);
    if (move && isNum(move.high) && isNum(move.low)) {
        notes.move = {
            high: move.high,
            low: move.low,
            ...(move.source === 'ticks' || move.source === 'candles' ? { source: move.source } : {}),
            ...(typeof move.interval === 'string' && move.interval.trim() ? { interval: move.interval.trim() } : {}),
            ...(move.partial === true ? { partial: true } : {}),
        };
    }
    const earlyExit = readEarlyExitConfig(r.earlyExit);
    if (earlyExit) notes.earlyExit = earlyExit;
    if (Array.isArray(r.postHocFields)) {
        const clean = [...new Set(r.postHocFields.filter((f): f is PostHocField => typeof f === 'string' && VALID_POST_HOC.has(f)))];
        if (clean.length > 0) notes.postHocFields = clean;
    }
    return Object.keys(notes).length > 0 ? { notes } : {};
};

/** The notes, reason and playbook an order hands to the position and every exit. */
export const carryNotes = (
    from: { notes?: PaperTradeNotes; thesis?: string; skillSlug?: string },
): Pick<PaperPosition, 'notes' | 'thesis' | 'skillSlug'> => ({
    ...(from.skillSlug ? { skillSlug: from.skillSlug } : {}),
    ...(from.thesis ? { thesis: from.thesis } : {}),
    ...(from.notes ? { notes: from.notes } : {}),
});

/** The first page of a trade's record, written when the order is placed. */
export const openingNotes = (
    input: PaperOrderInput,
    plan: PaperTradePlan,
    nowMs: number,
): ReturnType<typeof carryNotes> => carryNotes({
    skillSlug: input.skill_slug,
    thesis: input.thesis,
    ...readPaperNotes({
        openedBy: 'trader',
        ...input.notes,
        plan,
        placedAt: nowMs,
        orderType: input.action === 'open_limit' ? 'limit' : 'market',
    }),
});

/** A moved stop or target joins the record; the first plan stays as it was. */
export const withChange = (position: PaperPosition, nowMs: number): Pick<PaperPosition, 'notes'> => ({
    notes: {
        ...position.notes,
        changes: [
            ...(position.notes?.changes ?? []),
            { at: nowMs, stopLoss: position.stopLoss, takeProfits: [...position.takeProfits] },
        ],
    },
});

/**
 * Carry notes/lesson/thesis/closeReason sent alongside `modify_sl_tp` or `close`
 * onto the position so nothing the trader or agent wrote is silently dropped.
 */
export const mergeActionNotes = (
    position: PaperPosition,
    input: PaperOrderInput,
    isClose: boolean,
    nowMs?: number,
): PaperPosition => {
    const added = readPaperNotes(input.notes).notes;
    const rawThesis = input.thesis?.trim();
    if (!added && !rawThesis) return position;
    const prev = position.notes ?? {};
    const nextNotes: PaperTradeNotes = { ...prev };
    const alreadyHadExit = position.closedQty > 0;
    const postHoc = new Set<PostHocField>(prev.postHocFields ?? []);
    if (added) {
        for (const field of PRE_TRADE_NOTE_FIELDS) {
            if (added[field] && !prev[field]) {
                nextNotes[field] = added[field];
                if (alreadyHadExit || isClose) postHoc.add(field);
            }
        }
        if (added.lesson) nextNotes.lesson = added.lesson;
        if (added.earlyExit && !isClose) {
            const stampedCi = added.earlyExit.candleInvalidation
                ? { ...added.earlyExit.candleInvalidation, armedAt: added.earlyExit.candleInvalidation.armedAt ?? nowMs }
                : undefined;
            nextNotes.earlyExit = {
                ...prev.earlyExit,
                ...added.earlyExit,
                ...(stampedCi ? { candleInvalidation: stampedCi } : {}),
            };
        }
        if (isClose) {
            if (added.closedBy) nextNotes.closedBy = added.closedBy;
            if (added.closeReason) nextNotes.closeReason = added.closeReason;
        }
    }
    let nextThesis = position.thesis;
    if (rawThesis && !isClose && !position.thesis) {
        nextThesis = rawThesis;
        if (alreadyHadExit) postHoc.add('thesis');
    } else if (rawThesis && isClose && !nextNotes.closeReason) {
        nextNotes.closeReason = rawThesis;
    }
    if (postHoc.size > 0) nextNotes.postHocFields = [...postHoc];
    return {
        ...position,
        ...(nextThesis ? { thesis: nextThesis } : {}),
        ...(Object.keys(nextNotes).length > 0 ? { notes: nextNotes } : {}),
    };
};

export interface AnnotateResult {
    found: boolean;
    changed: boolean;
    account: PaperAccount;
}

/**
 * Add to the record of a waiting, open or finished trade. Words only, and only
 * into blanks: the reason a trade was taken cannot be rewritten once its result
 * is known, and any pre-trade field filled after an exit has closed is stamped
 * in `postHocFields` so it never looks like the original pre-trade plan.
 * `lesson` is the one text field that may be updated; `move` fills only when absent.
 */
export const annotatePaperTrade = (account: PaperAccount, input: PaperOrderInput): AnnotateResult => {
    const added = readPaperNotes(input.notes).notes ?? {};
    const thesis = input.thesis?.trim() || '';
    const closedIds = new Set([
        ...account.closedTrades.map(t => t.positionId),
        ...(account.pastTrades ?? []).map(t => t.positionId),
    ]);
    let found = false;
    let changed = false;

    const add = <T extends Pick<PaperPosition | PaperPendingOrder, 'notes' | 'thesis'>>(
        rows: T[],
        idOf: (row: T) => string,
        id?: string,
    ): T[] => rows.map(row => {
        if (!id || idOf(row) !== id) return row;
        found = true;
        const rowId = idOf(row);
        const afterClose = closedIds.has(rowId);
        const prev = row.notes ?? {};
        const nextNotes: PaperTradeNotes = { ...prev };
        const postHoc = new Set<PostHocField>(prev.postHocFields ?? []);
        let rowChanged = false;

        for (const field of PRE_TRADE_NOTE_FIELDS) {
            const incoming = added[field];
            if (incoming && !prev[field]) {
                nextNotes[field] = incoming;
                if (afterClose) postHoc.add(field);
                rowChanged = true;
            }
        }
        if (added.lesson && added.lesson !== prev.lesson) {
            nextNotes.lesson = added.lesson;
            rowChanged = true;
        }
        if (added.move && !prev.move) {
            nextNotes.move = added.move;
            rowChanged = true;
        }
        if (added.earlyExit && !afterClose) {
            const merged = { ...prev.earlyExit, ...added.earlyExit };
            if (JSON.stringify(merged) !== JSON.stringify(prev.earlyExit)) {
                nextNotes.earlyExit = merged;
                rowChanged = true;
            }
        }
        let nextThesis = row.thesis;
        if (thesis && !row.thesis) {
            nextThesis = thesis;
            if (afterClose) postHoc.add('thesis');
            rowChanged = true;
        }
        if (!rowChanged) return row;
        changed = true;
        if (postHoc.size > 0) nextNotes.postHocFields = [...postHoc];
        return { ...row, ...(nextThesis ? { thesis: nextThesis } : {}), notes: nextNotes };
    });

    const next: PaperAccount = {
        ...account,
        positions: add(account.positions, p => p.id, input.position_id),
        closedTrades: add(account.closedTrades, t => t.positionId, input.position_id),
        ...(account.pastTrades ? { pastTrades: add(account.pastTrades, t => t.positionId, input.position_id) } : {}),
        pendingOrders: add(account.pendingOrders, o => o.id, input.order_id),
    };
    return { found, changed, account: changed ? next : account };
};

/**
 * Archive ONLY fully finished trades when resetting a paper account.
 * Partial exits whose position was still open at reset time are NOT archived
 * as finished trades (preventing a reset from turning a half-sold open position
 * into a fake finished win).
 */
export const archiveFinishedTrades = (
    existing: Pick<PaperAccount, 'positions' | 'closedTrades' | 'pastTrades'>,
): PaperSettledTrade[] => {
    const stillOpen = new Set(existing.positions.map(p => p.id));
    const finished = existing.closedTrades.filter(t => !stillOpen.has(t.positionId));
    return [...finished, ...(existing.pastTrades ?? [])];
};

/** Validate and normalize a persisted array of closed/past paper settlements. */
export const readStoredClosedTrades = (
    stored: unknown,
    issues: string[],
    helpers: {
        isFiniteNum: (v: unknown) => v is number;
        numOr: (v: unknown, fb: number, min?: number) => number;
        tpList: (v: unknown, out: string[], label: string) => number[];
        sanitizeEntryContext: (raw: unknown) => PaperSettledTrade['entryContext'];
    },
): PaperSettledTrade[] => ((Array.isArray(stored) ? stored : []) as Array<Record<string, unknown> | null>).flatMap(t => {
    const ok = t && typeof t.positionId === 'string' && typeof t.symbol === 'string'
        && (t.side === 'long' || t.side === 'short')
        && [t.qty, t.entryPrice, t.exitPrice, t.grossPnlUsd, t.feesUsd, t.fundingPaidUsd,
            t.netPnlUsd, t.rMultiple, t.openedAt, t.closedAt, t.leverage].every(helpers.isFiniteNum)
        && ['sl', 'tp', 'manual_close', 'liquidation'].includes(String(t.exitReason));
    if (!ok) { issues.push('a closed settlement failed validation and was dropped'); return []; }
    const { entryContext: rawEntryCtx, indicatorsAtExit: rawExitInd, ...rawRest } = t as Record<string, unknown>;
    const cleanClosedCtx = helpers.sanitizeEntryContext(rawEntryCtx);
    const cleanExitInd = sanitizeIndicatorSnapshot(rawExitInd);
    return [{
        ...(rawRest as unknown as PaperSettledTrade),
        ...readPaperNotes(t.notes),
        closedQty: helpers.numOr(t.closedQty, t.qty as number, 0),
        takeProfits: helpers.tpList(t.takeProfits, issues, `settlement ${String(t.positionId)} takeProfits`),
        ...(helpers.isFiniteNum(t.highPrice) && t.highPrice > 0 ? { highPrice: t.highPrice } : {}),
        ...(helpers.isFiniteNum(t.lowPrice) && t.lowPrice > 0 ? { lowPrice: t.lowPrice } : {}),
        ...(cleanClosedCtx ? { entryContext: cleanClosedCtx } : {}),
        ...(cleanExitInd ? { indicatorsAtExit: cleanExitInd } : {}),
    }];
});

const TOOL_FIELDS: ReadonlyArray<readonly [string, typeof TEXT_FIELDS[number]]> = [
    ['strategy', 'strategy'],
    ['timeframe', 'timeframe'],
    ['evidence', 'evidence'],
    ['cancel_if', 'cancelIf'],
    ['lesson', 'lesson'],
    ['close_reason', 'closeReason'],
];

const actorName = (sessionId?: string | null): string =>
    (sessionId?.startsWith('agent:') ? sessionId.slice('agent:'.length) : 'August');

/** What an agent wrote about its trade, with who opened or closed it. */
export const notesFromTool = (args: Record<string, unknown>, sessionId?: string | null): { notes?: PaperTradeNotes } => {
    const opening = args.action === 'open_market' || args.action === 'open_limit';
    const closing = args.action === 'close';
    const fallbackReason = closing && !args.close_reason && typeof args.reason === 'string' ? args.reason : undefined;
    const earlyExit = readEarlyExitConfig({
        profit_fade: args.profit_fade,
        candle_invalidation: args.candle_invalidation,
    });
    return readPaperNotes({
        ...Object.fromEntries(TOOL_FIELDS.map(([from, to]) => [to, args[from]])),
        ...(fallbackReason ? { closeReason: fallbackReason } : {}),
        ...(earlyExit ? { earlyExit } : {}),
        ...(opening ? { openedBy: actorName(sessionId) } : {}),
        ...(closing ? { closedBy: actorName(sessionId) } : {}),
    });
};

/** An agent's order without a named strategy and a reason would leave a trade
 *  nobody can learn from, so it is refused before anything is placed. */
export const undocumentedOrder = (
    args: Record<string, unknown>,
): { ok: false; error: string; reason: string; account?: undefined } | null => {
    if (args.action !== 'open_market' && args.action !== 'open_limit') return null;
    const missing = ['strategy', 'thesis'].filter(key => typeof args[key] !== 'string' || !(args[key] as string).trim());
    if (missing.length === 0) return null;
    return {
        ok: false,
        error: 'undocumented_order',
        reason: `every paper trade is documented: add ${missing.join(' and ')} (strategy = the setup's name, thesis = why this trade, here, now)`,
    };
};
