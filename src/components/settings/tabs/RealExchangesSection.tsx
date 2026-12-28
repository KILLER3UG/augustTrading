/**
 * Settings > Real exchanges: the connections to Bitget, Binance Futures and OKX.
 * API secrets go straight to the Windows vault and leave the form once they are saved. Closing a position here takes the
 * same two steps as any real order: a preview, then the trader's confirmation with a token that works once.
 */

import React, { useState } from 'react';
import { toneClass } from '../../../utils/runStatus';
import { useConfirmDialog } from '../../shared/ConfirmDialog';
import { ShieldCheck } from '../../shared/Icons';
import { RealExchangeForm } from './RealExchangeForm';
import AccountSnapshot from './realExchanges/AccountSnapshot';
import CloseConfirm from './realExchanges/CloseConfirm';
import ConnectionCard from './realExchanges/ConnectionCard';
import { useExchangeConnections } from './realExchanges/useExchangeConnections';
import { SettingsButton, SettingsGroup } from './shared';

export const RealExchangesSection: React.FC = () => {
    const { confirm, ConfirmDialogComponent } = useConfirmDialog();
    const exchanges = useExchangeConnections(confirm);
    const { available, connections, snapshots, busyId, statusNote, errorNote, pendingClose, setStatusNote, setErrorNote } = exchanges;
    const [formOpen, setFormOpen] = useState(false);

    return (
        <div className="space-y-4" data-testid="settings-real-exchanges">
            <SettingsGroup
                title="Real exchanges (Bitget · Binance Futures · OKX)"
                description="Paper and real trading side by side. Create Read + Trade ONLY API keys (never enable Withdrawals). Credentials are encrypted in the desktop Windows DPAPI vault and never visible to AI models or backups. Every real order requires your 2-step approval in August. On Binance, Test & sync also removes stops and targets August left behind after a trade closed."
            >
                <div className="space-y-3 p-4">
                    {!available && (
                        <p className="rounded-control border border-hairline bg-surface-page px-3 py-2 text-ui-xs text-zinc-400">
                            Real exchange connections run inside the August desktop app (Rust DPAPI vault + direct signed HTTPS). Open August Desktop to add Bitget, Binance Futures, or OKX API keys.
                        </p>
                    )}

                    <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-ui-xs text-zinc-400">
                            <ShieldCheck className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
                            <span>{connections.length} connected exchange{connections.length === 1 ? '' : 's'}</span>
                        </span>
                        <SettingsButton
                            testId="exchange-add-toggle"
                            disabled={!available}
                            onClick={() => { setFormOpen(v => !v); setErrorNote(null); }}
                        >
                            {formOpen ? 'Cancel' : 'Connect exchange'}
                        </SettingsButton>
                    </div>

                    {formOpen && (
                        <RealExchangeForm
                            onSaved={saved => {
                                setFormOpen(false);
                                setErrorNote(null);
                                setStatusNote(`Saved ${saved.label} (key ••••${saved.apiKeyLast4}) encrypted in Windows DPAPI vault.`);
                            }}
                            onError={setErrorNote}
                        />
                    )}

                    {connections.map(connection => {
                        const snapshot = snapshots[connection.id];
                        const isBusy = busyId === connection.id;
                        return (
                            <ConnectionCard
                                key={connection.id}
                                connection={connection}
                                isBusy={isBusy}
                                onToggle={() => { void exchanges.toggleEnabled(connection); }}
                                onTest={() => { void exchanges.test(connection); }}
                                onRemove={() => { void exchanges.remove(connection); }}
                            >
                                {snapshot && (
                                    <AccountSnapshot
                                        snapshot={snapshot}
                                        canAct={connection.enabled && !isBusy}
                                        onClosePosition={position => { void exchanges.askToClose(connection, position); }}
                                        onCancelOrder={order => { void exchanges.cancelOrder(connection, order); }}
                                    />
                                )}
                            </ConnectionCard>
                        );
                    })}

                    {pendingClose && (
                        <CloseConfirm
                            preview={pendingClose}
                            isBusy={busyId === pendingClose.connectionId}
                            onConfirm={() => { void exchanges.confirmClose(); }}
                            onCancel={exchanges.dismissClose}
                        />
                    )}

                    {statusNote && <p role="status" className="text-ui-xs text-zinc-400">{statusNote}</p>}
                    {errorNote && <p role="alert" className={`text-ui-xs ${toneClass('negative', 'softText')}`}>{errorNote}</p>}
                </div>
            </SettingsGroup>
            {ConfirmDialogComponent}
        </div>
    );
};
