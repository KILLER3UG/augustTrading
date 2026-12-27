/**
 * Talks to the desktop side, which keeps the exchange keys and sends the real orders (Bitget, Binance, OKX). Outside the
 * desktop app, only the list of connections works, and it is empty.
 *
 * A real order needs two steps by the trader: `previewRealOrder`, then a second tap that calls `executeApprovedRealOrder`.
 * The desk tools and the agent bridge must never import this file. They get the limits, without keys, from
 * `exchangeLimits`.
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
        try { fn(connections); } catch { /* the other listeners still run */ }
    }
};

const requireBridge = (message: string): TauriExchangeBridge => {
    const bridge = getBridge();
    if (!bridge) throw new Error(message);
    return bridge;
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
        try { fn(trade); } catch { /* the order was already placed */ }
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

export const saveExchangeConnection = async (input: SaveExchangeConnectionInput): Promise<ExchangeConnectionMeta> => {
    const res = await requireBridge('Real exchange connections require the August desktop app (Windows DPAPI vault).').saveConnection(input);
    if (!res.ok || !res.connection) throw new Error(res.error || 'Could not save exchange connection');
    await listExchangeConnections().catch(() => {});
    return res.connection;
};

export const deleteExchangeConnection = async (connectionId: string): Promise<boolean> => {
    const res = await requireBridge('Desktop app required to manage exchange connections.').deleteConnection(connectionId);
    if (!res.ok) throw new Error(res.error || 'Could not delete exchange connection');
    await listExchangeConnections().catch(() => {});
    return res.removed === true;
};

/** Checks the keys, reads the account, and copies closed positions to the Trade Log. */
export const testExchangeConnection = async (connectionId: string): Promise<ExchangeAccountSnapshot> => {
    const res = await requireBridge('Desktop app required to test exchange connections.').testConnection(connectionId);
    if (!res.ok || !res.snapshot) throw new Error(res.error || 'Connection test failed');
    // Loaded here because this file is part of the startup code and only a sync needs the other one.
    await (await import('./closedFillSync')).syncClosedFills(res.snapshot);
    return res.snapshot;
};

export const fetchExchangeAccountSnapshot = async (connectionId: string): Promise<ExchangeAccountSnapshot> => {
    const res = await requireBridge('Desktop app required to read exchange account.').accountSnapshot(connectionId);
    if (!res.ok || !res.snapshot) throw new Error(res.error || 'Could not fetch exchange account');
    return res.snapshot;
};

/** Step one: the desktop side checks the order and returns a code that works once. Nothing is sent yet. */
export const previewRealOrder = async (draft: RealOrderDraft): Promise<RealOrderPreview> => {
    const res = await requireBridge('Desktop app required to place real exchange orders.').previewOrder(draft);
    if (!res.ok || !res.preview) throw new Error(res.error || 'Order failed risk preview');
    return res.preview;
};

/** Step two: sends the order that belongs to this code. Call it only after the trader's own tap. */
export const executeApprovedRealOrder = async (confirmationToken: string): Promise<RealOrderReceipt> => {
    const res = await requireBridge('Desktop app required to execute real exchange orders.').executeOrder(confirmationToken);
    if (!res.ok || !res.receipt) throw new Error(res.error || 'Exchange order execution failed');
    return res.receipt;
};

export const cancelRealOrder = async (connectionId: string, symbol: string, orderId: string): Promise<void> => {
    const res = await requireBridge('Desktop app required to cancel exchange orders.').cancelOrder(connectionId, symbol, orderId);
    if (!res.ok) throw new Error(res.error || 'Could not cancel exchange order');
};
