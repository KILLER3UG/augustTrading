import type { FC, ReactNode } from 'react';
import type { ExchangeAccountSnapshot, ExchangeOpenOrder, ExchangePosition } from '../../../../types/exchange';
import { toneClass } from '../../../../utils/runStatus';
import { SettingsButton } from '../shared';
import { fmtUsd } from './fmtUsd';

/** Leftover stops and targets a sync removed, or that need the trader. */
export const ExchangeSyncNotes: FC<{ notes?: string[] }> = ({ notes }) => (notes?.length ? (
    <ul className="space-y-0.5 text-ui-2xs text-zinc-400" data-testid="exchange-sync-notes">
        {notes.map(note => <li key={note}>{note}</li>)}
    </ul>
) : null);

const Pnl: FC<{ usd: number }> = ({ usd }) => (
    <span className={usd >= 0 ? toneClass('positive', 'softText') : toneClass('negative', 'softText')}>
        {usd > 0 ? '+' : ''}{fmtUsd(usd)}
    </span>
);

const Figure: FC<{ label: string; children: ReactNode }> = ({ label, children }) => (
    <div>
        <span className="block text-ui-2xs text-zinc-500">{label}</span>
        {children}
    </div>
);

const ROW = 'flex flex-wrap items-center justify-between gap-2 rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5';

interface AccountSnapshotProps {
    snapshot: ExchangeAccountSnapshot;
    /** False while the connection is off or busy. */
    canAct: boolean;
    onClosePosition: (position: ExchangePosition) => void;
    onCancelOrder: (order: ExchangeOpenOrder) => void;
}

/** What an account held at the last sync. */
const AccountSnapshot: FC<AccountSnapshotProps> = ({ snapshot, canAct, onClosePosition, onCancelOrder }) => (
    <div className="space-y-2 border-t border-hairline pt-2.5 font-figure text-ui-xs tabular-nums">
        <div className="grid grid-cols-3 gap-2">
            <Figure label="Equity"><span className="text-zinc-200 font-semibold">{fmtUsd(snapshot.equityUsd)}</span></Figure>
            <Figure label="Available"><span className="text-zinc-200">{fmtUsd(snapshot.availableBalanceUsd)}</span></Figure>
            <Figure label="Unrealized PnL"><Pnl usd={snapshot.unrealizedPnlUsd} /></Figure>
        </div>

        <ExchangeSyncNotes notes={snapshot.notes} />

        {snapshot.positions.length > 0 && (
            <div className="space-y-1 pt-1">
                <span className="block text-ui-2xs text-zinc-500">Open positions ({snapshot.positions.length})</span>
                {snapshot.positions.map((position, i) => (
                    <div key={`${position.symbol}-${position.side}-${i}`} className={ROW}>
                        <span className="text-zinc-200">
                            {position.symbol} {position.side.toUpperCase()} {position.leverage}x · qty {position.quantity} @ {position.entryPrice}
                        </span>
                        <div className="flex items-center gap-2">
                            <Pnl usd={position.unrealizedPnlUsd} />
                            <SettingsButton disabled={!canAct} onClick={() => onClosePosition(position)}>
                                Close…
                            </SettingsButton>
                        </div>
                    </div>
                ))}
            </div>
        )}

        {snapshot.openOrders.length > 0 && (
            <div className="space-y-1 pt-1">
                <span className="block text-ui-2xs text-zinc-500">Open orders ({snapshot.openOrders.length})</span>
                {snapshot.openOrders.map(order => (
                    <div key={order.orderId} className={ROW}>
                        <span className="text-zinc-300">
                            {order.symbol} {order.side.toUpperCase()} {order.orderType} · qty {order.quantity} @ {order.price}
                        </span>
                        <SettingsButton disabled={!canAct} onClick={() => onCancelOrder(order)}>
                            Cancel
                        </SettingsButton>
                    </div>
                ))}
            </div>
        )}
    </div>
);

export default AccountSnapshot;
