import { useEffect, useState } from 'react';
import { EXCHANGE_VENUES } from '../../../../services/exchange/exchangeVenues';
import {
    cancelRealOrder,
    deleteExchangeConnection,
    executeApprovedRealOrder,
    isExchangeBridgeAvailable,
    listExchangeConnections,
    previewRealOrder,
    saveExchangeConnection,
    subscribeExchangeConnections,
    testExchangeConnection,
} from '../../../../services/exchange/ExchangeService';
import type {
    ExchangeAccountSnapshot,
    ExchangeConnectionMeta,
    ExchangeOpenOrder,
    ExchangePosition,
    RealOrderPreview,
} from '../../../../types/exchange';
import type { useConfirmDialog } from '../../../shared/ConfirmDialog';
import { fmtUsd } from './fmtUsd';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The connected exchanges, what each account holds, and what the trader can do with them. */
export function useExchangeConnections(confirm: ReturnType<typeof useConfirmDialog>['confirm']) {
    const available = isExchangeBridgeAvailable();
    const [connections, setConnections] = useState<ExchangeConnectionMeta[]>([]);
    /** By connection id, from the last sync. */
    const [snapshots, setSnapshots] = useState<Record<string, ExchangeAccountSnapshot>>({});
    /** The connection with a running action. */
    const [busyId, setBusyId] = useState<string | null>(null);
    const [statusNote, setStatusNote] = useState<string | null>(null);
    const [errorNote, setErrorNote] = useState<string | null>(null);
    /** A close that waits for the trader's confirmation. */
    const [pendingClose, setPendingClose] = useState<RealOrderPreview | null>(null);

    useEffect(() => {
        if (!available) return undefined;
        let alive = true;
        const unsubscribe = subscribeExchangeConnections(list => { if (alive) setConnections(list); });
        void listExchangeConnections()
            .then(list => { if (alive) setConnections(list); })
            .catch(err => { if (alive) setErrorNote(messageOf(err)); });
        return () => { alive = false; unsubscribe(); };
    }, [available]);

    const run = async (connectionId: string, action: () => Promise<void>): Promise<void> => {
        setErrorNote(null);
        setBusyId(connectionId);
        try {
            await action();
        } catch (err) {
            setErrorNote(messageOf(err));
        } finally {
            setBusyId(null);
        }
    };

    const sync = async (connectionId: string): Promise<ExchangeAccountSnapshot> => {
        const snapshot = await testExchangeConnection(connectionId);
        setSnapshots(prev => ({ ...prev, [connectionId]: snapshot }));
        return snapshot;
    };

    /** After an action that may have changed the account. A failed sync leaves the last known state on screen. */
    const syncQuietly = async (connectionId: string): Promise<void> => {
        await sync(connectionId).catch(() => null);
    };

    const toggleEnabled = ({ id, venue, mode, enabled }: ExchangeConnectionMeta): Promise<void> => run(id, async () => {
        await saveExchangeConnection({ id, venue, mode, enabled: !enabled });
    });

    const test = ({ id, label }: ExchangeConnectionMeta): Promise<void> => {
        setStatusNote(null);
        return run(id, async () => {
            const { equityUsd, positions, openOrders } = await sync(id);
            setStatusNote(`${label} connected — equity ${fmtUsd(equityUsd)}, ${positions.length} open position(s), ${openOrders.length} open order(s).`);
        });
    };

    const remove = async ({ id, label }: ExchangeConnectionMeta): Promise<void> => {
        const ok = await confirm({
            title: `Remove ${label}?`,
            message: 'Deletes the encrypted API credentials from this computer. Open positions on the exchange are not touched.',
            confirmLabel: 'Remove connection',
            destructive: true,
        });
        if (!ok) return;
        await run(id, async () => {
            await deleteExchangeConnection(id);
            setSnapshots(({ [id]: _removed, ...others }) => others);
            setStatusNote(`Removed ${label}.`);
        });
    };

    /** Prepares the close and shows it. Nothing is sent until `confirmClose`. */
    const askToClose = ({ id }: ExchangeConnectionMeta, position: ExchangePosition): Promise<void> => {
        setStatusNote(null);
        return run(id, async () => {
            setPendingClose(await previewRealOrder({
                connectionId: id,
                symbol: position.symbol,
                side: position.side === 'long' ? 'sell' : 'buy',
                orderType: 'market',
                quantity: position.quantity,
                referencePrice: position.markPrice > 0 ? position.markPrice : position.entryPrice,
                leverage: position.leverage,
                reduceOnly: true,
            }));
        });
    };

    const confirmClose = async (): Promise<void> => {
        if (!pendingClose) return;
        const { connectionId, confirmationToken } = pendingClose;
        await run(connectionId, async () => {
            try {
                const { venue, mode, orderId, warnings } = await executeApprovedRealOrder(confirmationToken);
                setStatusNote(`Close submitted on ${EXCHANGE_VENUES[venue].shortName} (${mode}) · #${orderId}${warnings.length ? ` — ${warnings.join(' ')}` : ''}`);
            } catch (err) {
                setErrorNote(messageOf(err));
            }
            // The token works once. Sync after a failure too, because the close may still have gone through.
            setPendingClose(null);
            await syncQuietly(connectionId);
        });
    };

    const cancelOrder = ({ id, label }: ExchangeConnectionMeta, { symbol, orderId }: ExchangeOpenOrder): Promise<void> => run(id, async () => {
        await cancelRealOrder(id, symbol, orderId);
        setStatusNote(`Cancelled order #${orderId} on ${label}.`);
        await syncQuietly(id);
    });

    return {
        available, connections, snapshots, busyId, statusNote, errorNote, pendingClose,
        setStatusNote, setErrorNote,
        toggleEnabled, test, remove, askToClose, confirmClose, cancelOrder,
        dismissClose: () => setPendingClose(null),
    };
}
