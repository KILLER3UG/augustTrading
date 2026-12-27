/**
 * RealExchangesSection — Settings UI for connecting Bitget, Binance Futures,
 * and OKX alongside the local Paper Broker.
 *
 * Security invariants:
 * - Secrets and passphrases are sent straight to the Rust DPAPI vault and
 *   cleared from React state immediately after saving.
 * - Listed connections show only masked `apiKeyLast4`.
 * - Closing a live position from this panel goes through the exact same
 *   2-step preview -> single-use confirmationToken -> execute flow.
 */

import React, { useEffect, useState } from 'react';
import { ShieldCheck } from '../../shared/Icons';
import { ToggleSwitch } from '../../shared/ToggleSwitch';
import { useConfirmDialog } from '../../shared/ConfirmDialog';
import { SettingsButton, SettingsGroup } from './shared';
import type {
    ExchangeAccountSnapshot,
    ExchangeConnectionMeta,
    ExchangePosition,
    RealOrderPreview,
} from '../../../types/exchange';
import { EXCHANGE_VENUES } from '../../../services/exchange/exchangeVenues';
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
} from '../../../services/exchange/ExchangeService';
import { RealExchangeForm } from './RealExchangeForm';
import { TONE, toneClass } from '../../../utils/runStatus';

const fmtUsd = (n: number): string =>
    `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Leftover stops and targets a sync removed, or that need the trader. */
export const ExchangeSyncNotes: React.FC<{ notes?: string[] }> = ({ notes }) => (notes?.length ? (
    <ul className="space-y-0.5 text-ui-2xs text-zinc-400" data-testid="exchange-sync-notes">
        {notes.map(note => <li key={note}>{note}</li>)}
    </ul>
) : null);

export const RealExchangesSection: React.FC = () => {
    const { confirm, ConfirmDialogComponent } = useConfirmDialog();
    const desktopAvailable = isExchangeBridgeAvailable();
    const [connections, setConnections] = useState<ExchangeConnectionMeta[]>([]);
    const [snapshots, setSnapshots] = useState<Record<string, ExchangeAccountSnapshot>>({});
    const [busyId, setBusyId] = useState<string | null>(null);
    const [statusNote, setStatusNote] = useState<string | null>(null);
    const [errorNote, setErrorNote] = useState<string | null>(null);

    const [formOpen, setFormOpen] = useState(false);

    // Pending 2-step position close confirmation
    const [pendingClose, setPendingClose] = useState<RealOrderPreview | null>(null);

    useEffect(() => {
        if (!desktopAvailable) return undefined;
        let alive = true;
        const unsub = subscribeExchangeConnections(list => { if (alive) setConnections(list); });
        void listExchangeConnections()
            .then(list => { if (alive) setConnections(list); })
            .catch(err => { if (alive) setErrorNote(err instanceof Error ? err.message : String(err)); });
        return () => { alive = false; unsub(); };
    }, [desktopAvailable]);

    const handleToggleEnabled = async (conn: ExchangeConnectionMeta): Promise<void> => {
        setErrorNote(null);
        setBusyId(conn.id);
        try {
            await saveExchangeConnection({
                id: conn.id,
                venue: conn.venue,
                mode: conn.mode,
                enabled: !conn.enabled,
            });
        } catch (err) {
            setErrorNote(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(null);
        }
    };

    const handleTest = async (conn: ExchangeConnectionMeta): Promise<void> => {
        setErrorNote(null);
        setStatusNote(null);
        setBusyId(conn.id);
        try {
            const snap = await testExchangeConnection(conn.id);
            setSnapshots(prev => ({ ...prev, [conn.id]: snap }));
            setStatusNote(
                `${conn.label} connected — equity ${fmtUsd(snap.equityUsd)}, ${snap.positions.length} open position(s), ${snap.openOrders.length} open order(s).`,
            );
        } catch (err) {
            setErrorNote(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(null);
        }
    };

    const handleDelete = async (conn: ExchangeConnectionMeta): Promise<void> => {
        const ok = await confirm({
            title: `Remove ${conn.label}?`,
            message: 'Deletes the encrypted API credentials from this computer. Open positions on the exchange are not touched.',
            confirmLabel: 'Remove connection',
            destructive: true,
        });
        if (!ok) return;
        setErrorNote(null);
        setBusyId(conn.id);
        try {
            await deleteExchangeConnection(conn.id);
            setSnapshots(prev => {
                const next = { ...prev };
                delete next[conn.id];
                return next;
            });
            setStatusNote(`Removed ${conn.label}.`);
        } catch (err) {
            setErrorNote(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(null);
        }
    };

    const handleArmClosePosition = async (conn: ExchangeConnectionMeta, pos: ExchangePosition): Promise<void> => {
        setErrorNote(null);
        setStatusNote(null);
        setBusyId(conn.id);
        try {
            const preview = await previewRealOrder({
                connectionId: conn.id,
                symbol: pos.symbol,
                side: pos.side === 'long' ? 'sell' : 'buy',
                orderType: 'market',
                quantity: pos.quantity,
                referencePrice: pos.markPrice > 0 ? pos.markPrice : pos.entryPrice,
                leverage: pos.leverage,
                reduceOnly: true,
            });
            setPendingClose(preview);
        } catch (err) {
            setErrorNote(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(null);
        }
    };

    const handleConfirmClose = async (): Promise<void> => {
        if (!pendingClose) return;
        const target = pendingClose;
        setErrorNote(null);
        setBusyId(target.connectionId);
        try {
            const receipt = await executeApprovedRealOrder(target.confirmationToken);
            setPendingClose(null);
            setStatusNote(`Close submitted on ${EXCHANGE_VENUES[receipt.venue].shortName} (${receipt.mode}) · #${receipt.orderId}${receipt.warnings.length ? ` — ${receipt.warnings.join(' ')}` : ''}`);
            const refreshed = await testExchangeConnection(target.connectionId).catch(() => null);
            if (refreshed) setSnapshots(prev => ({ ...prev, [target.connectionId]: refreshed }));
        } catch (err) {
            setErrorNote(err instanceof Error ? err.message : String(err));
            setPendingClose(null);
            // The close may still have gone through; show what the exchange says now.
            const refreshed = await testExchangeConnection(target.connectionId).catch(() => null);
            if (refreshed) setSnapshots(prev => ({ ...prev, [target.connectionId]: refreshed }));
        } finally {
            setBusyId(null);
        }
    };

    const handleCancelOpenOrder = async (conn: ExchangeConnectionMeta, symbol: string, orderId: string): Promise<void> => {
        setErrorNote(null);
        setBusyId(conn.id);
        try {
            await cancelRealOrder(conn.id, symbol, orderId);
            setStatusNote(`Cancelled order #${orderId} on ${conn.label}.`);
            const refreshed = await testExchangeConnection(conn.id).catch(() => null);
            if (refreshed) setSnapshots(prev => ({ ...prev, [conn.id]: refreshed }));
        } catch (err) {
            setErrorNote(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(null);
        }
    };

    return (
        <div className="space-y-4" data-testid="settings-real-exchanges">
            <SettingsGroup
                title="Real exchanges (Bitget · Binance Futures · OKX)"
                description="Paper and real trading side by side. Create Read + Trade ONLY API keys (never enable Withdrawals). Credentials are encrypted in the desktop Windows DPAPI vault and never visible to AI models or backups. Every real order requires your 2-step approval in August. On Binance, Test & sync also removes stops and targets August left behind after a trade closed."
            >
                <div className="space-y-3 p-4">
                    {!desktopAvailable && (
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
                            disabled={!desktopAvailable}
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
                            onError={msg => setErrorNote(msg)}
                        />
                    )}

                    {connections.map(conn => {
                        const snap = snapshots[conn.id];
                        const isBusy = busyId === conn.id;
                        return (
                            <div key={conn.id} className="rounded-bubble border border-hairline bg-surface-page p-3.5 space-y-3" data-testid={`exchange-conn-${conn.id}`}>
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="min-w-0">
                                        <div className="flex items-center gap-2">
                                            <span className="text-ui-sm font-semibold text-zinc-100">{conn.label}</span>
                                            <span className={`rounded-control border px-1.5 py-0.5 font-figure text-ui-2xs ${conn.mode === 'live' ? `${TONE.negative.softBorder} ${toneClass('negative', 'softText')}` : 'border-hairline text-zinc-400'}`}>
                                                {conn.mode === 'live' ? 'LIVE' : 'DEMO'}
                                            </span>
                                            <span className="font-figure text-ui-2xs text-zinc-500">••••{conn.apiKeyLast4}</span>
                                        </div>
                                        <p className="mt-0.5 font-figure text-ui-2xs text-zinc-500">
                                            {EXCHANGE_VENUES[conn.venue].shortName} · caps: {conn.maxRiskPct}% risk · {conn.maxLeverage}x · ${conn.maxNotionalUsd.toLocaleString('en-US')} notional
                                        </p>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <ToggleSwitch
                                            checked={conn.enabled}
                                            onChange={() => { void handleToggleEnabled(conn); }}
                                            label={`Toggle ${conn.label}`}
                                        />
                                        <SettingsButton disabled={isBusy} onClick={() => { void handleTest(conn); }}>
                                            {isBusy ? 'Checking…' : 'Test & sync'}
                                        </SettingsButton>
                                        <SettingsButton tone="danger" disabled={isBusy} onClick={() => { void handleDelete(conn); }}>
                                            Remove
                                        </SettingsButton>
                                    </div>
                                </div>

                                {snap && (
                                    <div className="space-y-2 border-t border-hairline pt-2.5 font-figure text-ui-xs tabular-nums">
                                        <div className="grid grid-cols-3 gap-2">
                                            <div>
                                                <span className="block text-ui-2xs text-zinc-500">Equity</span>
                                                <span className="text-zinc-200 font-semibold">{fmtUsd(snap.equityUsd)}</span>
                                            </div>
                                            <div>
                                                <span className="block text-ui-2xs text-zinc-500">Available</span>
                                                <span className="text-zinc-200">{fmtUsd(snap.availableBalanceUsd)}</span>
                                            </div>
                                            <div>
                                                <span className="block text-ui-2xs text-zinc-500">Unrealized PnL</span>
                                                <span className={snap.unrealizedPnlUsd >= 0 ? toneClass('positive', 'softText') : toneClass('negative', 'softText')}>
                                                    {snap.unrealizedPnlUsd > 0 ? '+' : ''}{fmtUsd(snap.unrealizedPnlUsd)}
                                                </span>
                                            </div>
                                        </div>

                                        <ExchangeSyncNotes notes={snap.notes} />

                                        {snap.positions.length > 0 && (
                                            <div className="space-y-1 pt-1">
                                                <span className="block text-ui-2xs text-zinc-500">Open positions ({snap.positions.length})</span>
                                                {snap.positions.map((pos, i) => (
                                                    <div key={`${pos.symbol}-${pos.side}-${i}`} className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5">
                                                        <span className="text-zinc-200">
                                                            {pos.symbol} {pos.side.toUpperCase()} {pos.leverage}x · qty {pos.quantity} @ {pos.entryPrice}
                                                        </span>
                                                        <div className="flex items-center gap-2">
                                                            <span className={pos.unrealizedPnlUsd >= 0 ? toneClass('positive', 'softText') : toneClass('negative', 'softText')}>
                                                                {pos.unrealizedPnlUsd > 0 ? '+' : ''}{fmtUsd(pos.unrealizedPnlUsd)}
                                                            </span>
                                                            <SettingsButton disabled={!conn.enabled || isBusy} onClick={() => { void handleArmClosePosition(conn, pos); }}>
                                                                Close…
                                                            </SettingsButton>
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        )}

                                        {snap.openOrders.length > 0 && (
                                            <div className="space-y-1 pt-1">
                                                <span className="block text-ui-2xs text-zinc-500">Open orders ({snap.openOrders.length})</span>
                                                {snap.openOrders.map(ord => (
                                                    <div key={ord.orderId} className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5">
                                                        <span className="text-zinc-300">
                                                            {ord.symbol} {ord.side.toUpperCase()} {ord.orderType} · qty {ord.quantity} @ {ord.price}
                                                        </span>
                                                        <SettingsButton disabled={!conn.enabled || isBusy} onClick={() => { void handleCancelOpenOrder(conn, ord.symbol, ord.orderId); }}>
                                                            Cancel
                                                        </SettingsButton>
                                                    </div>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        );
                    })}

                    {pendingClose && (
                        <div className={`rounded-bubble border ${TONE.negative.softBorder} ${TONE.negative.faintSurface} p-3 space-y-2`} data-testid="exchange-close-confirm">
                            <p className="text-ui-xs font-semibold text-zinc-100">
                                Confirm reduce-only close — {pendingClose.mode.toUpperCase()} · {EXCHANGE_VENUES[pendingClose.venue].shortName}
                            </p>
                            <p className="font-figure text-ui-xs text-zinc-300">
                                {pendingClose.side.toUpperCase()} {pendingClose.quantity} {pendingClose.symbol} (Market, reduce-only) · est. {fmtUsd(pendingClose.estimatedNotionalUsd)}
                            </p>
                            <div className="flex items-center gap-2">
                                <SettingsButton
                                    tone="danger"
                                    disabled={busyId === pendingClose.connectionId}
                                    onClick={() => { void handleConfirmClose(); }}
                                >
                                    {busyId === pendingClose.connectionId ? 'Closing…' : 'Confirm & close position'}
                                </SettingsButton>
                                <SettingsButton
                                    disabled={busyId === pendingClose.connectionId}
                                    onClick={() => setPendingClose(null)}
                                >
                                    Cancel
                                </SettingsButton>
                            </div>
                        </div>
                    )}

                    {statusNote && <p role="status" className="text-ui-xs text-zinc-400">{statusNote}</p>}
                    {errorNote && <p role="alert" className={`text-ui-xs ${toneClass('negative', 'softText')}`}>{errorNote}</p>}
                </div>
            </SettingsGroup>
            {ConfirmDialogComponent}
        </div>
    );
};
