import React, { useState } from 'react';
import { fmtPrice } from '../../utils/formatters';
import { display } from '../../utils/symbol';
import { Button } from '../ui/Button';
import { ConfirmCancel, ConfirmClose } from './realPositions/Confirmations';
import PositionRow from './realPositions/PositionRow';
import { fmtUsd } from './realPositions/fmtUsd';
import { useRealPositions } from './realPositions/useRealPositions';

interface Props {
    onChangeSymbol?: (symbol: string) => void;
}

/**
 * Positions and open orders on a connected exchange, real or demo. Every order from here is a preview first and then a tap
 * by the trader. No model can reach this code.
 */
const RealPositionsBar: React.FC<Props> = ({ onChangeSymbol }) => {
    const account = useRealPositions();
    const { connections, connection, snapshot, isSyncing, isBusy, notice } = account;
    const [open, setOpen] = useState(false);

    if (!connection) return null;

    const toggleOpen = (): void => {
        setOpen(!open);
        if (!open && !snapshot) void account.sync();
    };

    return (
        <section data-testid="real-positions-bar" className="shrink-0 border-t border-hairline bg-surface-page">
            <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-ui-xs">
                <button
                    type="button"
                    aria-expanded={open}
                    onClick={toggleOpen}
                    className="flex items-center gap-2 text-zinc-200 hover:text-zinc-100"
                >
                    <span className="rounded-badge border border-hairline bg-zinc-800 px-1.5 py-0.5 text-ui-2xs font-medium text-zinc-200">
                        {connection.mode === 'live' ? 'Real' : 'Demo'}
                    </span>
                    <span className="font-medium">{connection.label}</span>
                    {snapshot && (
                        <span className="font-figure text-zinc-400">
                            {fmtUsd(snapshot.equityUsd)} · {snapshot.positions.length} pos · {snapshot.openOrders.length} ord
                        </span>
                    )}
                    <span className="text-zinc-500">{open ? '▾' : '▴'}</span>
                </button>
                {connections.length > 1 && (
                    <select
                        aria-label="Exchange connection"
                        disabled={isBusy || isSyncing}
                        value={connection.id}
                        onChange={e => account.select(e.target.value)}
                        className="h-6 rounded-control border border-hairline bg-surface-panel px-1.5 text-ui-2xs text-zinc-300 disabled:opacity-50"
                    >
                        {connections.map(c => (
                            <option key={c.id} value={c.id}>{c.label} ({c.mode})</option>
                        ))}
                    </select>
                )}
                <Button onClick={() => void account.sync()} disabled={isSyncing || isBusy}>
                    {isSyncing ? 'Syncing…' : 'Sync'}
                </Button>
                {notice && <span role="status" className="truncate text-ui-2xs text-zinc-400">{notice}</span>}
            </div>

            {open && (
                <div className="space-y-2 border-t border-hairline px-3 py-2 text-ui-xs">
                    {!!snapshot?.notes?.length && (
                        <ul className="space-y-0.5 rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5 text-ui-2xs text-zinc-400">
                            {snapshot.notes.map((n, i) => <li key={i}>{n}</li>)}
                        </ul>
                    )}
                    {account.pendingClose && (
                        <ConfirmClose
                            pending={account.pendingClose}
                            isBusy={isBusy}
                            onConfirm={() => void account.confirmClose()}
                            onDismiss={account.dismissClose}
                        />
                    )}
                    {account.pendingCancel && (
                        <ConfirmCancel
                            pending={account.pendingCancel}
                            isBusy={isBusy}
                            onConfirm={() => void account.confirmCancel()}
                            onDismiss={account.dismissCancel}
                        />
                    )}

                    {snapshot && snapshot.positions.length > 0 ? (
                        <ul className="divide-y divide-hairline rounded-control border border-hairline">
                            {snapshot.positions.map(position => (
                                <PositionRow
                                    key={`${position.symbol}-${position.side}`}
                                    position={position}
                                    isBusy={isBusy}
                                    onOpenChart={() => onChangeSymbol?.(position.symbol)}
                                    onClose={fraction => void account.askToClose(position, fraction)}
                                />
                            ))}
                        </ul>
                    ) : (
                        <p className="text-zinc-500">{snapshot ? 'No open exchange positions.' : 'Click Sync to load live positions.'}</p>
                    )}

                    {snapshot && snapshot.openOrders.length > 0 && (
                        <ul className="divide-y divide-hairline rounded-control border border-hairline">
                            {snapshot.openOrders.map(o => (
                                <li key={o.orderId} className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 font-figure text-zinc-300">
                                    <span>Order {display(o.symbol)} · {o.side} {o.orderType} · {o.quantity} @ {fmtPrice(o.price)} ({o.status})</span>
                                    <Button onClick={() => account.askToCancel(o)} disabled={isBusy}>Cancel order</Button>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}
        </section>
    );
};

export default RealPositionsBar;
