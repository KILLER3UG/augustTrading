/**
 * paperIndicatorCapture — coordinates entry-time and exit-time indicator
 * capture for PaperBrokerService without blocking order fills or inflating
 * PaperBrokerService.ts past its file-size ceiling.
 *
 *  - When an explicit `indicatorProvider` is supplied (tests or callers with
 *    ready candles), snapshots are captured synchronously before persisting.
 *  - In live runtime (`liveCapture: true`), snapshots run asynchronously in
 *    the background and patch the persisted account under `withWriteLock`,
 *    re-emitting updated settlements so the Trade Log updates seamlessly.
 */

import type { TradeIndicatorSnapshot } from '../../types/paper';
import type { PaperAccount, PaperSettledTrade, PaperTickOutcome } from './paperCore';
import type {
    IndicatorCaptureRequest,
    IndicatorSnapshotProvider,
} from './paperIndicatorSnapshot';

export type { IndicatorCaptureRequest, IndicatorSnapshotProvider };

/** Lazy-loaded so PaperBrokerService never drags TA calculators into the startup bundle. */
const liveCaptureLazy: IndicatorSnapshotProvider = async (req) => {
    const mod = await import('./paperIndicatorSnapshot');
    return mod.captureLiveIndicatorSnapshot(req);
};

export interface PaperIndicatorStoreOps {
    username: string;
    withWriteLock: <T>(fn: () => Promise<T>) => Promise<T>;
    getAccount: (username: string, nowMs: number) => Promise<PaperAccount>;
    persistAccount: (account: PaperAccount, username: string) => Promise<void>;
    publishSettlements: (settlements: PaperSettledTrade[]) => void;
}

const sameSlice = (a: PaperSettledTrade, b: PaperSettledTrade): boolean =>
    a.positionId === b.positionId && a.closedAt === b.closedAt && a.exitReason === b.exitReason && a.exitPrice === b.exitPrice;

/** Patch entry indicators onto a position, pending order, or already-settled trade. */
const patchEntryOnAccount = (
    account: PaperAccount,
    target: { positionId?: string; orderId?: string },
    snap: TradeIndicatorSnapshot,
): { changed: boolean; updatedSettlements: PaperSettledTrade[] } => {
    let changed = false;
    const updatedSettlements: PaperSettledTrade[] = [];
    if (target.positionId) {
        const pos = account.positions.find(p => p.id === target.positionId);
        if (pos?.entryContext) {
            pos.entryContext = { ...pos.entryContext, indicatorsAtEntry: snap };
            changed = true;
        }
        for (const s of account.closedTrades) {
            if (s.positionId === target.positionId && s.entryContext && !s.entryContext.indicatorsAtEntry) {
                s.entryContext = { ...s.entryContext, indicatorsAtEntry: snap };
                updatedSettlements.push(s);
                changed = true;
            }
        }
    }
    if (target.orderId) {
        const ord = account.pendingOrders.find(o => o.id === target.orderId);
        if (ord?.entryContext) {
            ord.entryContext = { ...ord.entryContext, indicatorsAtEntry: snap };
            changed = true;
        }
    }
    return { changed, updatedSettlements };
};

/** Patch exit indicators onto matching closed settlement slices. */
const patchExitOnAccount = (
    account: PaperAccount,
    targets: readonly PaperSettledTrade[],
    snap: TradeIndicatorSnapshot,
): { changed: boolean; updatedSettlements: PaperSettledTrade[] } => {
    let changed = false;
    const updatedSettlements: PaperSettledTrade[] = [];
    for (const s of account.closedTrades) {
        if (targets.some(t => sameSlice(s, t))) {
            s.indicatorsAtExit = snap;
            updatedSettlements.push(s);
            changed = true;
        }
    }
    return { changed, updatedSettlements };
};

const runBackgroundPatch = (
    ops: PaperIndicatorStoreOps,
    asOfMs: number,
    capture: () => Promise<TradeIndicatorSnapshot | undefined>,
    apply: (account: PaperAccount, snap: TradeIndicatorSnapshot) => { changed: boolean; updatedSettlements: PaperSettledTrade[] },
): void => {
    void capture()
        .then(async snap => {
            if (!snap) return;
            await ops.withWriteLock(async () => {
                const latest = await ops.getAccount(ops.username, asOfMs);
                const { changed, updatedSettlements } = apply(latest, snap);
                if (!changed) return;
                await ops.persistAccount(latest, ops.username);
                if (updatedSettlements.length > 0) ops.publishSettlements(updatedSettlements);
            });
        })
        .catch(() => { /* best-effort enrichment never interrupts trading */ });
};

/** Capture and attach entry/exit indicators for an order receipt. */
export const enrichOrderIndicators = async (params: {
    action: string;
    account: PaperAccount;
    positionId?: string;
    orderId?: string;
    settlements?: readonly PaperSettledTrade[];
    nowMs: number;
    provider?: IndicatorSnapshotProvider;
    liveCapture: boolean;
    ops: PaperIndicatorStoreOps;
}): Promise<void> => {
    const { action, account, positionId, orderId, settlements, nowMs, provider, liveCapture, ops } = params;
    const fn = provider ?? (liveCapture ? liveCaptureLazy : undefined);
    if (!fn) return;

    if (action === 'open_market' || action === 'open_limit') {
        const pos = positionId ? account.positions.find(p => p.id === positionId) : undefined;
        const ord = orderId ? account.pendingOrders.find(o => o.id === orderId) : undefined;
        const target = pos ?? ord;
        if (!target) return;
        const req: IndicatorCaptureRequest = {
            symbol: target.symbol,
            side: target.side,
            refPrice: pos ? pos.entryPrice : ord!.limitPrice,
            stopLoss: target.stopLoss,
            asOfMs: nowMs,
        };
        if (provider) {
            const snap = await fn(req).catch(() => undefined);
            if (snap) patchEntryOnAccount(account, { positionId, orderId }, snap);
        } else {
            runBackgroundPatch(ops, nowMs, () => fn(req), (acct, snap) => patchEntryOnAccount(acct, { positionId, orderId }, snap));
        }
    }

    if (settlements && settlements.length > 0) {
        const first = settlements[0];
        const req: IndicatorCaptureRequest = {
            symbol: first.symbol,
            side: first.side,
            refPrice: first.exitPrice,
            asOfMs: first.closedAt,
        };
        if (provider) {
            const snap = await fn(req).catch(() => undefined);
            if (snap) {
                for (const s of settlements) (s as PaperSettledTrade).indicatorsAtExit = snap;
                patchExitOnAccount(account, settlements, snap);
            }
        } else {
            runBackgroundPatch(ops, first.closedAt, () => fn(req), (acct, snap) => patchExitOnAccount(acct, settlements, snap));
        }
    }
};

/** Capture and attach fill-time entry indicators + exit-time settlement indicators on tick events. */
export const enrichTickIndicators = async (params: {
    outcome: PaperTickOutcome;
    timestamp: number;
    provider?: IndicatorSnapshotProvider;
    liveCapture: boolean;
    ops: PaperIndicatorStoreOps;
}): Promise<void> => {
    const { outcome, timestamp, provider, liveCapture, ops } = params;
    const fn = provider ?? (liveCapture ? liveCaptureLazy : undefined);
    if (!fn) return;

    const filledIds = outcome.events
        .filter(e => e.type === 'pending_fill' && e.positionId)
        .map(e => e.positionId as string);

    for (const pid of filledIds) {
        const pos = outcome.account.positions.find(p => p.id === pid);
        const settled = pos ? undefined : outcome.settlements.find(s => s.positionId === pid);
        const target = pos ?? settled;
        if (!target) continue;
        const req: IndicatorCaptureRequest = {
            symbol: target.symbol,
            side: target.side,
            refPrice: target.entryPrice,
            stopLoss: target.entryContext?.initialStopLoss ?? target.stopLoss,
            asOfMs: timestamp,
        };
        if (provider) {
            const snap = await fn(req).catch(() => undefined);
            if (snap) patchEntryOnAccount(outcome.account, { positionId: pid }, snap);
        } else {
            runBackgroundPatch(ops, timestamp, () => fn(req), (acct, snap) => patchEntryOnAccount(acct, { positionId: pid }, snap));
        }
    }

    if (outcome.settlements.length > 0) {
        const byPos = new Map<string, PaperSettledTrade[]>();
        for (const s of outcome.settlements) {
            const list = byPos.get(s.positionId);
            if (list) list.push(s);
            else byPos.set(s.positionId, [s]);
        }
        for (const group of byPos.values()) {
            const last = group[group.length - 1];
            const req: IndicatorCaptureRequest = {
                symbol: last.symbol,
                side: last.side,
                refPrice: last.exitPrice,
                asOfMs: last.closedAt,
            };
            if (provider) {
                const snap = await fn(req).catch(() => undefined);
                if (snap) {
                    for (const s of group) s.indicatorsAtExit = snap;
                    patchExitOnAccount(outcome.account, group, snap);
                }
            } else {
                runBackgroundPatch(ops, last.closedAt, () => fn(req), (acct, snap) => patchExitOnAccount(acct, group, snap));
            }
        }
    }
};
