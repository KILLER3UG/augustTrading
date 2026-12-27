/**
 * ExchangeService — renderer client for the Rust DPAPI-encrypted exchange vault
 * and approval-gated real-order execution (Bitget, Binance Futures, OKX).
 *
 * SECURITY BOUNDARY:
 * - Never imported by `src/services/analysis/deskTools/` or the MCP bridge. They
 *   reach only `exchangeLimits`, which reads the caps (no keys) so a change can
 *   be put on a card; the trader's confirm on that card is what writes one.
 * - Real orders ONLY fire when the trader completes the 2-step in-app approval
 *   flow (`previewRealOrder` -> explicit user click -> `executeApprovedRealOrder`).
 * - Web builds without the desktop Tauri shell fail closed with a clear message.
 */

import type { TauriExchangeBridge } from '../../bridge/exchangeBridge';
import type {
    ExchangeAccountSnapshot,
    ExchangeConnectionMeta,
    RealOrderDraft,
    RealOrderPreview,
    RealOrderReceipt,
    SaveExchangeConnectionInput,
} from '../../types/exchange';
import type { LoggedTrade } from '../../types/trade';
import { closedFillToLoggedTrade } from './exchangeCore';
import { getActiveUsername } from '../../utils/activeUser';

type ExchangeListener = (connections: ExchangeConnectionMeta[]) => void;
type RealOrderJournalSink = (trade: LoggedTrade) => void;
const listeners = new Set<ExchangeListener>();
const journalSinks = new Set<RealOrderJournalSink>();
let cachedConnections: ExchangeConnectionMeta[] = [];

const getBridge = (): TauriExchangeBridge | null => {
    if (typeof window === 'undefined') return null;
    const api = (window as unknown as { electronAPI?: { exchange?: TauriExchangeBridge } }).electronAPI;
    return api?.exchange ?? null;
};

const notify = (connections: ExchangeConnectionMeta[]): void => {
    cachedConnections = connections;
    for (const fn of listeners) {
        try { fn(connections); } catch { /* listener failure must not break state updates */ }
    }
};

export const isExchangeBridgeAvailable = (): boolean => getBridge() !== null;

export const getCachedExchangeConnections = (): ExchangeConnectionMeta[] => cachedConnections;

export const subscribeExchangeConnections = (fn: ExchangeListener): (() => void) => {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
};

export const registerRealOrderJournalSink = (fn: RealOrderJournalSink): (() => void) => {
    journalSinks.add(fn);
    return () => { journalSinks.delete(fn); };
};

export const publishRealOrderTrade = (trade: LoggedTrade): void => {
    for (const fn of journalSinks) {
        try { fn(trade); } catch { /* journal sink error must not break order flow */ }
    }
};

export const listExchangeConnections = async (): Promise<ExchangeConnectionMeta[]> => {
    const bridge = getBridge();
    if (!bridge) return [];
    const res = await bridge.listConnections();
    if (!res.ok) throw new Error(res.error || 'Could not read exchange connections');
    const list = res.connections ?? [];
    notify(list);
    return list;
};

export const saveExchangeConnection = async (
    input: SaveExchangeConnectionInput,
): Promise<ExchangeConnectionMeta> => {
    const bridge = getBridge();
    if (!bridge) throw new Error('Real exchange connections require the August desktop app (Windows DPAPI vault).');
    const res = await bridge.saveConnection(input);
    if (!res.ok || !res.connection) throw new Error(res.error || 'Could not save exchange connection');
    await listExchangeConnections().catch(() => {});
    return res.connection;
};

export const deleteExchangeConnection = async (connectionId: string): Promise<boolean> => {
    const bridge = getBridge();
    if (!bridge) throw new Error('Desktop app required to manage exchange connections.');
    const res = await bridge.deleteConnection(connectionId);
    if (!res.ok) throw new Error(res.error || 'Could not delete exchange connection');
    await listExchangeConnections().catch(() => {});
    return res.removed === true;
};

export const syncClosedFillsFromSnapshot = (snapshot: ExchangeAccountSnapshot): LoggedTrade[] => {
    const fills = snapshot.recentClosedFills ?? [];
    if (fills.length === 0) return [];
    const targetUser = getActiveUsername();
    const trades = fills.map(f => closedFillToLoggedTrade(f, snapshot));
    for (const trade of trades) {
        publishRealOrderTrade(trade);
    }
    // Archive closed fills into the unified training archive + best-effort zero-lookahead backfill
    void Promise.all([
        import('../learning/trainingArchive'),
        import('../journal/indicatorBackfill'),
    ]).then(async ([archMod, backMod]) => {
        await archMod.upsertTrainingRecords(trades.map(t => archMod.trainingRecordFromLoggedTrade(t)), targetUser);
        await backMod.backfillTrainingCorpus({ user: targetUser, trades, maxRecords: Math.min(10, trades.length) });
    }).catch(() => { /* best-effort training archive enrichment */ });
    return trades;
};

export const testExchangeConnection = async (
    connectionId: string,
): Promise<ExchangeAccountSnapshot> => {
    const bridge = getBridge();
    if (!bridge) throw new Error('Desktop app required to test exchange connections.');
    const res = await bridge.testConnection(connectionId);
    if (!res.ok || !res.snapshot) throw new Error(res.error || 'Connection test failed');
    syncClosedFillsFromSnapshot(res.snapshot);
    return res.snapshot;
};

export const fetchExchangeAccountSnapshot = async (
    connectionId: string,
): Promise<ExchangeAccountSnapshot> => {
    const bridge = getBridge();
    if (!bridge) throw new Error('Desktop app required to read exchange account.');
    const res = await bridge.accountSnapshot(connectionId);
    if (!res.ok || !res.snapshot) throw new Error(res.error || 'Could not fetch exchange account');
    return res.snapshot;
};

export const previewRealOrder = async (draft: RealOrderDraft): Promise<RealOrderPreview> => {
    const bridge = getBridge();
    if (!bridge) throw new Error('Desktop app required to place real exchange orders.');
    const res = await bridge.previewOrder(draft);
    if (!res.ok || !res.preview) throw new Error(res.error || 'Order failed risk preview');
    return res.preview;
};

export const executeApprovedRealOrder = async (
    confirmationToken: string,
): Promise<RealOrderReceipt> => {
    const bridge = getBridge();
    if (!bridge) throw new Error('Desktop app required to execute real exchange orders.');
    const res = await bridge.executeOrder(confirmationToken);
    if (!res.ok || !res.receipt) throw new Error(res.error || 'Exchange order execution failed');
    return res.receipt;
};

export const cancelRealOrder = async (
    connectionId: string,
    symbol: string,
    orderId: string,
): Promise<void> => {
    const bridge = getBridge();
    if (!bridge) throw new Error('Desktop app required to cancel exchange orders.');
    const res = await bridge.cancelOrder(connectionId, symbol, orderId);
    if (!res.ok) throw new Error(res.error || 'Could not cancel exchange order');
};
