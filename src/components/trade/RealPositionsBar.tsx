/**
 * RealPositionsBar — live Real/Demo exchange positions & open orders bar
 * mounted beside PaperPositionsPanel when at least one exchange connection is
 * enabled on desktop.
 *
 * SECURITY INVARIANT (owner ruling 2026-12-25):
 *  - Every close / trim action goes through the 2-step Rust approval flow
 *    (`previewRealOrder` -> explicit trader click -> `executeApprovedRealOrder`).
 *  - Every order cancel requires a 2-step in-app confirmation bound to the
 *    exact `connectionId` / `venue` / `mode`.
 *  - Connection switches increment a generation guard so stale async responses
 *    from an old connection (e.g. Demo vs Live) can NEVER paint or target a
 *    different connection.
 *  - Zero AI/MCP path can invoke this component or its exchange bridge.
 */
import React, { useEffect, useRef, useState } from 'react';
import type {
    ExchangeAccountSnapshot,
    ExchangeConnectionMeta,
    ExchangeMode,
    ExchangeOpenOrder,
    ExchangePosition,
    ExchangeVenue,
    RealOrderPreview,
} from '../../types/exchange';
import { buildRealPartialCloseDraft, EXCHANGE_VENUES } from '../../services/exchange/exchangeCore';
import {
    cancelRealOrder,
    executeApprovedRealOrder,
    getCachedExchangeConnections,
    isExchangeBridgeAvailable,
    listExchangeConnections,
    previewRealOrder,
    subscribeExchangeConnections,
    testExchangeConnection,
} from '../../services/exchange/ExchangeService';
import { fmtPrice } from '../../utils/formatters';
import { outcomeChip, outcomeText } from '../../utils/outcomeTone';
import { TONE, toneClass } from '../../utils/runStatus';
import { display } from '../../utils/symbol';
import { Button } from '../ui/Button';

interface Props {
    onChangeSymbol?: (symbol: string) => void;
}

interface BoundPendingCancel {
    connectionId: string;
    venue: ExchangeVenue;
    mode: ExchangeMode;
    order: ExchangeOpenOrder;
}

const fmtUsd = (n: number): string => {
    const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return n < 0 ? `-$${abs}` : `$${abs}`;
};

const fmtSignedUsd = (n: number): string => (n > 0 ? `+${fmtUsd(n)}` : fmtUsd(n));

const RealPositionsBar: React.FC<Props> = ({ onChangeSymbol }) => {
    const [connections, setConnections] = useState<ExchangeConnectionMeta[]>(
        () => getCachedExchangeConnections().filter(c => c.enabled),
    );
    const [selectedId, setSelectedId] = useState<string>(
        () => getCachedExchangeConnections().find(c => c.enabled)?.id ?? '',
    );
    const [open, setOpen] = useState(false);
    const [snapshot, setSnapshot] = useState<ExchangeAccountSnapshot | null>(null);
    const [syncing, setSyncing] = useState(false);
    const [pendingPreview, setPendingPreview] = useState<{ label: string; preview: RealOrderPreview } | null>(null);
    const [pendingCancel, setPendingCancel] = useState<BoundPendingCancel | null>(null);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<string | null>(null);
    const aliveRef = useRef(true);
    const connGenRef = useRef(0);

    useEffect(() => {
        aliveRef.current = true;
        if (!isExchangeBridgeAvailable()) return undefined;
        const apply = (list: ExchangeConnectionMeta[]) => {
            if (!aliveRef.current) return;
            const enabled = list.filter(c => c.enabled);
            setConnections(enabled);
            setSelectedId(prev => (enabled.some(c => c.id === prev) ? prev : (enabled[0]?.id ?? '')));
        };
        const unsub = subscribeExchangeConnections(apply);
        void listExchangeConnections().then(apply).catch(() => {});
        return () => { aliveRef.current = false; connGenRef.current += 1; unsub(); };
    }, []);

    const activeConn = connections.find(c => c.id === selectedId) ?? connections[0] ?? null;
    const activeConnId = activeConn?.id ?? '';

    // Clear all connection-scoped state & invalidate in-flight requests whenever activeConn changes
    useEffect(() => {
        connGenRef.current += 1;
        setSnapshot(null);
        setPendingPreview(null);
        setPendingCancel(null);
        setSyncing(false);
        setBusy(false);
        setNotice(null);
    }, [activeConnId]);

    const handleSync = async (connId?: string, force = false): Promise<void> => {
        const id = connId ?? activeConnId;
        if (!id || (syncing && !force)) return;
        const myGen = connGenRef.current;
        setSyncing(true);
        setNotice(null);
        try {
            const snap = await testExchangeConnection(id);
            if (!aliveRef.current || connGenRef.current !== myGen) return;
            setSnapshot(snap);
            const fillCount = snap.recentClosedFills?.length ?? 0;
            const fillSuffix = fillCount > 0 ? ` · ${fillCount} recent fill${fillCount === 1 ? '' : 's'} checked` : '';
            setNotice(`Synced ${EXCHANGE_VENUES[snap.venue].shortName} (${snap.mode})${fillSuffix}`);
        } catch (err) {
            if (aliveRef.current && connGenRef.current === myGen) {
                setNotice(err instanceof Error ? err.message : 'Exchange sync failed.');
            }
        } finally {
            if (aliveRef.current && connGenRef.current === myGen) setSyncing(false);
        }
    };

    const handleArmClose = async (pos: ExchangePosition, fraction: 0.25 | 0.5 | 1.0): Promise<void> => {
        if (!activeConn || busy) return;
        const myGen = connGenRef.current;
        const targetId = activeConn.id;
        setBusy(true);
        setNotice(null);
        setPendingCancel(null);
        try {
            const draft = buildRealPartialCloseDraft(targetId, pos, fraction);
            const preview = await previewRealOrder(draft);
            if (!aliveRef.current || connGenRef.current !== myGen) return;
            const pctLabel = Math.round(fraction * 100);
            setPendingPreview({ label: `Close ${pctLabel}% ${display(pos.symbol)} (${draft.quantity})`, preview });
        } catch (err) {
            if (aliveRef.current && connGenRef.current === myGen) {
                setNotice(err instanceof Error ? err.message : 'Could not arm close preview.');
            }
        } finally {
            if (aliveRef.current && connGenRef.current === myGen) setBusy(false);
        }
    };

    const handleConfirmClose = async (): Promise<void> => {
        if (!pendingPreview || busy) return;
        const myGen = connGenRef.current;
        const targetConnId = pendingPreview.preview.connectionId;
        const token = pendingPreview.preview.confirmationToken;
        setBusy(true);
        setNotice(null);
        try {
            const receipt = await executeApprovedRealOrder(token);
            if (!aliveRef.current || connGenRef.current !== myGen) return;
            setPendingPreview(null);
            setNotice(receipt.ok ? `Executed ${receipt.symbol} reduce-only order #${receipt.orderId}.` : (receipt.error ?? 'Order failed.'));
            void handleSync(targetConnId, true);
        } catch (err) {
            if (aliveRef.current && connGenRef.current === myGen) {
                setPendingPreview(null);
                setNotice(err instanceof Error ? err.message : 'Execution failed.');
            }
        } finally {
            if (aliveRef.current && connGenRef.current === myGen) setBusy(false);
        }
    };

    const handleConfirmCancel = async (): Promise<void> => {
        if (!pendingCancel || busy) return;
        const myGen = connGenRef.current;
        const { connectionId, order } = pendingCancel;
        setBusy(true);
        setNotice(null);
        try {
            await cancelRealOrder(connectionId, order.symbol, order.orderId);
            if (!aliveRef.current || connGenRef.current !== myGen) return;
            setNotice(`Canceled order #${order.orderId} (${display(order.symbol)}).`);
            setPendingCancel(null);
            void handleSync(connectionId, true);
        } catch (err) {
            if (aliveRef.current && connGenRef.current === myGen) {
                setNotice(err instanceof Error ? err.message : 'Cancel failed.');
            }
        } finally {
            if (aliveRef.current && connGenRef.current === myGen) setBusy(false);
        }
    };

    if (!activeConn) return null;

    const posCount = snapshot?.positions.length ?? 0;
    const ordCount = snapshot?.openOrders.length ?? 0;
    const isLivePreview = pendingPreview?.preview.mode === 'live';

    return (
        <section data-testid="real-positions-bar" className="shrink-0 border-t border-hairline bg-surface-page">
            <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-ui-xs">
                <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => {
                        const next = !open;
                        setOpen(next);
                        if (next && !snapshot) void handleSync(activeConn.id);
                    }}
                    className="flex items-center gap-2 text-zinc-200 hover:text-zinc-100"
                >
                    <span className="rounded-badge border border-hairline bg-zinc-800 px-1.5 py-0.5 text-ui-2xs font-medium text-zinc-200">
                        {activeConn.mode === 'live' ? 'Real' : 'Demo'}
                    </span>
                    <span className="font-medium">{activeConn.label}</span>
                    {snapshot && (
                        <span className="font-figure text-zinc-400">
                            {fmtUsd(snapshot.equityUsd)} · {posCount} pos · {ordCount} ord
                        </span>
                    )}
                    <span className="text-zinc-500">{open ? '▾' : '▴'}</span>
                </button>
                {connections.length > 1 && (
                    <select
                        aria-label="Exchange connection"
                        disabled={busy || syncing}
                        value={activeConn.id}
                        onChange={e => setSelectedId(e.target.value)}
                        className="h-6 rounded-control border border-hairline bg-surface-panel px-1.5 text-ui-2xs text-zinc-300 disabled:opacity-50"
                    >
                        {connections.map(c => (
                            <option key={c.id} value={c.id}>{c.label} ({c.mode})</option>
                        ))}
                    </select>
                )}
                <Button onClick={() => void handleSync(activeConn.id)} disabled={syncing || busy}>
                    {syncing ? 'Syncing…' : 'Sync'}
                </Button>
                {notice && <span role="status" className="truncate text-ui-2xs text-zinc-400">{notice}</span>}
            </div>

            {open && (
                <div className="space-y-2 border-t border-hairline px-3 py-2 text-ui-xs">
                    {snapshot?.notes && snapshot.notes.length > 0 && (
                        <ul className="space-y-0.5 rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5 text-ui-2xs text-zinc-400">
                            {snapshot.notes.map((n, i) => <li key={i}>{n}</li>)}
                        </ul>
                    )}
                    {pendingPreview && (
                        <div className={`flex flex-wrap items-center justify-between gap-2 rounded-control border px-2.5 py-2 ${isLivePreview ? TONE.negative.border : 'border-hairline'} bg-surface-panel`}>
                            <span className={`font-figure ${isLivePreview ? TONE.negative.text : 'text-zinc-200'}`}>
                                Confirm {pendingPreview.label} on {EXCHANGE_VENUES[pendingPreview.preview.venue].shortName} ({pendingPreview.preview.mode.toUpperCase()}) · ~{fmtUsd(pendingPreview.preview.estimatedNotionalUsd)}
                            </span>
                            <div className="flex items-center gap-1.5">
                                <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleConfirmClose()}
                                    className={`h-7 rounded-control px-2.5 text-ui-xs font-semibold transition-colors disabled:opacity-50 ${isLivePreview ? `${toneClass('negative', 'surface')} ${toneClass('negative')} border ${TONE.negative.border}` : 'bg-zinc-100 text-zinc-950 hover:bg-zinc-200'}`}
                                >
                                    Confirm {isLivePreview ? 'LIVE ' : ''}close
                                </button>
                                <Button onClick={() => setPendingPreview(null)} disabled={busy}>Cancel</Button>
                            </div>
                        </div>
                    )}
                    {pendingCancel && (
                        <div className={`flex flex-wrap items-center justify-between gap-2 rounded-control border px-2.5 py-2 ${pendingCancel.mode === 'live' ? TONE.negative.border : 'border-hairline'} bg-surface-panel`}>
                            <span className={`font-figure ${pendingCancel.mode === 'live' ? TONE.negative.text : 'text-zinc-200'}`}>
                                Cancel open {pendingCancel.order.side} order #{pendingCancel.order.orderId} on {display(pendingCancel.order.symbol)} ({EXCHANGE_VENUES[pendingCancel.venue].shortName} {pendingCancel.mode.toUpperCase()})?
                            </span>
                            <div className="flex items-center gap-1.5">
                                <Button onClick={() => void handleConfirmCancel()} disabled={busy}>Confirm cancel</Button>
                                <Button onClick={() => setPendingCancel(null)} disabled={busy}>Keep</Button>
                            </div>
                        </div>
                    )}

                    {snapshot && snapshot.positions.length > 0 ? (
                        <ul className="divide-y divide-hairline rounded-control border border-hairline">
                            {snapshot.positions.map(p => (
                                <li key={`${p.symbol}-${p.side}`} className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2">
                                    <div className="flex flex-wrap items-center gap-2 font-figure">
                                        <button type="button" onClick={() => onChangeSymbol?.(p.symbol)} className="font-semibold text-zinc-100 hover:underline">
                                            {display(p.symbol)}
                                        </button>
                                        <span className={`rounded-badge px-1.5 py-0.5 text-ui-2xs ${outcomeChip(p.side === 'long' ? 'win' : 'loss')}`}>
                                            {p.side === 'long' ? 'Long' : 'Short'} {p.leverage}x
                                        </span>
                                        <span className="text-zinc-400">Qty {p.quantity} · Entry {fmtPrice(p.entryPrice)} · Mark {fmtPrice(p.markPrice)}</span>
                                        {p.liquidationPrice !== null && (
                                            <span className="text-zinc-500">Liq {fmtPrice(p.liquidationPrice)}</span>
                                        )}
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <span className={`font-figure font-semibold ${outcomeText(p.unrealizedPnlUsd > 0 ? 'win' : p.unrealizedPnlUsd < 0 ? 'loss' : 'even')}`}>
                                            {fmtSignedUsd(p.unrealizedPnlUsd)}
                                        </span>
                                        <Button onClick={() => void handleArmClose(p, 0.25)} disabled={busy}>25%</Button>
                                        <Button onClick={() => void handleArmClose(p, 0.5)} disabled={busy}>50%</Button>
                                        <Button onClick={() => void handleArmClose(p, 1.0)} disabled={busy}>Close</Button>
                                    </div>
                                </li>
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
                                    <Button
                                        onClick={() => {
                                            setPendingPreview(null);
                                            setPendingCancel({
                                                connectionId: activeConn.id,
                                                venue: activeConn.venue,
                                                mode: activeConn.mode,
                                                order: o,
                                            });
                                        }}
                                        disabled={busy}
                                    >
                                        Cancel order
                                    </Button>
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
