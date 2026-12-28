import { useEffect, useRef, useState } from 'react';
import {
    cancelRealOrder,
    executeApprovedRealOrder,
    getCachedExchangeConnections,
    isExchangeBridgeAvailable,
    listExchangeConnections,
    previewRealOrder,
    subscribeExchangeConnections,
    testExchangeConnection,
} from '../../../services/exchange/ExchangeService';
import { EXCHANGE_VENUES } from '../../../services/exchange/exchangeVenues';
import { buildRealPartialCloseDraft } from '../../../services/exchange/realOrderDraft';
import type {
    ExchangeAccountSnapshot,
    ExchangeConnectionMeta,
    ExchangeOpenOrder,
    ExchangePosition,
    RealOrderPreview,
} from '../../../types/exchange';
import { display } from '../../../utils/symbol';

export interface PendingClose {
    label: string;
    preview: RealOrderPreview;
}

export interface PendingCancel {
    /** The order belongs to this connection, whichever one is selected later. */
    connection: ExchangeConnectionMeta;
    order: ExchangeOpenOrder;
}

/**
 * The account of one connected exchange. Closing and cancelling wait for the trader's confirmation. An answer that arrives
 * after the trader switched connections is dropped, so a demo order can never be taken for a real one.
 */
export function useRealPositions() {
    const [connections, setConnections] = useState<ExchangeConnectionMeta[]>(
        () => getCachedExchangeConnections().filter(c => c.enabled),
    );
    const [selectedId, setSelectedId] = useState(() => connections[0]?.id ?? '');
    const [snapshot, setSnapshot] = useState<ExchangeAccountSnapshot | null>(null);
    const [isSyncing, setIsSyncing] = useState(false);
    const [isBusy, setIsBusy] = useState(false);
    const [pendingClose, setPendingClose] = useState<PendingClose | null>(null);
    const [pendingCancel, setPendingCancel] = useState<PendingCancel | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    /** Goes up when the connection changes or the bar closes. */
    const generation = useRef(0);

    useEffect(() => {
        if (!isExchangeBridgeAvailable()) return undefined;
        let alive = true;
        const apply = (list: ExchangeConnectionMeta[]): void => {
            if (!alive) return;
            const enabled = list.filter(c => c.enabled);
            setConnections(enabled);
            setSelectedId(prev => (enabled.some(c => c.id === prev) ? prev : (enabled[0]?.id ?? '')));
        };
        const unsubscribe = subscribeExchangeConnections(apply);
        void listExchangeConnections().then(apply).catch(() => {});
        return () => { alive = false; unsubscribe(); };
    }, []);

    const connection = connections.find(c => c.id === selectedId) ?? connections[0] ?? null;
    const connectionId = connection?.id ?? '';

    useEffect(() => {
        setSnapshot(null);
        setPendingClose(null);
        setPendingCancel(null);
        setIsSyncing(false);
        setIsBusy(false);
        setNotice(null);
        return () => { generation.current += 1; };
    }, [connectionId]);

    /** Runs an action for the current connection. The action must check `isCurrent` after every wait. */
    const run = async (
        setRunning: (running: boolean) => void,
        failed: string,
        action: (isCurrent: () => boolean) => Promise<void>,
    ): Promise<void> => {
        const started = generation.current;
        const isCurrent = (): boolean => generation.current === started;
        setRunning(true);
        setNotice(null);
        try {
            await action(isCurrent);
        } catch (err) {
            if (isCurrent()) setNotice(err instanceof Error ? err.message : failed);
        } finally {
            if (isCurrent()) setRunning(false);
        }
    };

    const load = (id: string): Promise<void> => run(setIsSyncing, 'Exchange sync failed.', async isCurrent => {
        const loaded = await testExchangeConnection(id);
        if (!isCurrent()) return;
        setSnapshot(loaded);
        const fills = loaded.recentClosedFills?.length ?? 0;
        const checked = fills > 0 ? ` · ${fills} recent fill${fills === 1 ? '' : 's'} checked` : '';
        setNotice(`Synced ${EXCHANGE_VENUES[loaded.venue].shortName} (${loaded.mode})${checked}`);
    });

    const sync = async (): Promise<void> => {
        if (connectionId && !isSyncing) await load(connectionId);
    };

    const askToClose = async (position: ExchangePosition, fraction: 0.25 | 0.5 | 1): Promise<void> => {
        if (!connectionId || isBusy) return;
        setPendingCancel(null);
        await run(setIsBusy, 'Could not arm close preview.', async isCurrent => {
            const draft = buildRealPartialCloseDraft(connectionId, position, fraction);
            const preview = await previewRealOrder(draft);
            if (!isCurrent()) return;
            setPendingClose({ label: `Close ${Math.round(fraction * 100)}% ${display(position.symbol)} (${draft.quantity})`, preview });
        });
    };

    const confirmClose = async (): Promise<void> => {
        if (!pendingClose || isBusy) return;
        const { confirmationToken, connectionId: orderConnectionId } = pendingClose.preview;
        await run(setIsBusy, 'Execution failed.', async isCurrent => {
            // The token works once, so the question also goes away after a failure.
            const receipt = await executeApprovedRealOrder(confirmationToken)
                .finally(() => { if (isCurrent()) setPendingClose(null); });
            if (!isCurrent()) return;
            setNotice(receipt.ok ? `Executed ${receipt.symbol} reduce-only order #${receipt.orderId}.` : (receipt.error ?? 'Order failed.'));
            void load(orderConnectionId);
        });
    };

    const askToCancel = (order: ExchangeOpenOrder): void => {
        if (!connection) return;
        setPendingClose(null);
        setPendingCancel({ connection, order });
    };

    const confirmCancel = async (): Promise<void> => {
        if (!pendingCancel || isBusy) return;
        const { connection: { id }, order: { symbol, orderId } } = pendingCancel;
        await run(setIsBusy, 'Cancel failed.', async isCurrent => {
            await cancelRealOrder(id, symbol, orderId);
            if (!isCurrent()) return;
            setNotice(`Canceled order #${orderId} (${display(symbol)}).`);
            setPendingCancel(null);
            void load(id);
        });
    };

    return {
        connections, connection, select: setSelectedId,
        snapshot, isSyncing, isBusy, notice, pendingClose, pendingCancel,
        sync, askToClose, confirmClose, askToCancel, confirmCancel,
        dismissClose: () => setPendingClose(null),
        dismissCancel: () => setPendingCancel(null),
    };
}
