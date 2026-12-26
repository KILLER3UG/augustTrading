/**
 * TradeProposalLiveExecution — Paper & Real side by side on every TradeProposalCard.
 *
 * Owner ruling (2026-12-25): the trader approves EVERY real order inside the
 * app; no agent sends or approves one. This component renders a Real/Demo Order
 * button beside Simulate only when at least one exchange connection is enabled,
 * and enforces a 2-step Preview/Arm -> Explicit Confirm flow backed by Rust's
 * single-use 60s confirmation token.
 */

import React, { useEffect, useState } from 'react';
import type { TradeProposal } from '../../../services/trade/proposedTrade';
import type {
    ExchangeConnectionMeta,
    RealOrderDraft,
    RealOrderPreview,
    RealOrderReceipt,
    StopLossStatus,
} from '../../../types/exchange';
import {
    buildRealOrderDraftFromProposal,
    EXCHANGE_VENUES,
    realOrderReceiptToLoggedTrade,
    validateRealOrderDraft,
} from '../../../services/exchange/exchangeCore';
import {
    executeApprovedRealOrder,
    getCachedExchangeConnections,
    isExchangeBridgeAvailable,
    listExchangeConnections,
    previewRealOrder,
    publishRealOrderTrade,
    subscribeExchangeConnections,
} from '../../../services/exchange/ExchangeService';
import { formatLevel } from '../../../utils/verdictLevels';
import { getActiveUsername } from '../../../utils/activeUser';
import { TONE, toneClass } from '../../../utils/runStatus';

export interface LiveExecutionOptions {
    proposal: TradeProposal;
    planMode: boolean;
    refused?: string;
    guardBlock: string | null;
    equityUsd: number;
    riskPercent: number;
    leverage: number;
    liveMark?: number | null;
}

export const useLiveExchangeExecution = (opts: LiveExecutionOptions) => {
    const [connections, setConnections] = useState<ExchangeConnectionMeta[]>(
        () => getCachedExchangeConnections().filter(c => c.enabled),
    );
    const [drawerOpen, setDrawerOpen] = useState(false);
    const [selectedId, setSelectedId] = useState<string>(
        () => getCachedExchangeConnections().find(c => c.enabled)?.id ?? '',
    );
    const [orderType, setOrderType] = useState<'market' | 'limit'>('market');
    const [qtyText, setQtyText] = useState<string>('');
    const [levText, setLevText] = useState<string>(String(Math.max(1, Math.floor(opts.leverage || 1))));
    const [preview, setPreview] = useState<RealOrderPreview | null>(null);
    const [previewDraft, setPreviewDraft] = useState<RealOrderDraft | null>(null);
    const [receipt, setReceipt] = useState<RealOrderReceipt | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const blocked = opts.planMode || !!opts.refused || !!opts.guardBlock;

    useEffect(() => {
        if (!isExchangeBridgeAvailable()) return undefined;
        let alive = true;
        const apply = (list: ExchangeConnectionMeta[]) => {
            if (!alive) return;
            const enabled = list.filter(c => c.enabled);
            setConnections(enabled);
            setSelectedId(prev => (enabled.some(c => c.id === prev) ? prev : (enabled[0]?.id ?? '')));
        };
        const unsub = subscribeExchangeConnections(apply);
        void listExchangeConnections().then(apply).catch(() => {});
        return () => { alive = false; unsub(); };
    }, []);

    const activeConn = connections.find(c => c.id === selectedId) ?? connections[0] ?? null;

    const resetDraftFor = (conn: ExchangeConnectionMeta, nextOrderType: 'market' | 'limit'): void => {
        const draft = buildRealOrderDraftFromProposal({
            proposal: opts.proposal,
            connection: conn,
            equityUsd: opts.equityUsd,
            riskPct: opts.riskPercent,
            leverage: opts.leverage,
            orderType: nextOrderType,
            referencePrice: opts.liveMark,
        });
        setQtyText(draft.quantity > 0 ? String(draft.quantity) : '');
        setLevText(String(draft.leverage ?? 1));
        setPreview(null);
        setPreviewDraft(null);
        setError(null);
    };

    const handleSelectConnection = (nextId: string): void => {
        setSelectedId(nextId);
        const nextConn = connections.find(c => c.id === nextId);
        if (nextConn) resetDraftFor(nextConn, orderType);
    };

    const handleSelectOrderType = (nextType: 'market' | 'limit'): void => {
        setOrderType(nextType);
        if (activeConn) resetDraftFor(activeConn, nextType);
    };

    const openDrawer = (): void => {
        if (!activeConn || blocked) return;
        resetDraftFor(activeConn, orderType);
        setDrawerOpen(true);
    };

    const handlePreview = async (): Promise<void> => {
        if (!activeConn || blocked) return;
        setError(null);
        const qty = Number(qtyText);
        const lev = Number(levText);
        const base = buildRealOrderDraftFromProposal({
            proposal: opts.proposal,
            connection: activeConn,
            equityUsd: opts.equityUsd,
            riskPct: opts.riskPercent,
            leverage: Number.isInteger(lev) && lev >= 1 ? lev : 1,
            orderType,
            referencePrice: opts.liveMark,
        });
        const draft: RealOrderDraft = { ...base, quantity: qty, leverage: lev };
        const check = validateRealOrderDraft(draft, activeConn);
        if (!check.ok) {
            setError(check.reason);
            return;
        }
        setBusy(true);
        try {
            const p = await previewRealOrder(draft);
            setPreview(p);
            setPreviewDraft(draft);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const handleConfirm = async (): Promise<void> => {
        if (!preview || blocked) return;
        setError(null);
        setBusy(true);
        try {
            const res = await executeApprovedRealOrder(preview.confirmationToken);
            setReceipt(res);
            if (res.ok && previewDraft) {
                const logged = realOrderReceiptToLoggedTrade(res, previewDraft, {
                    strategy: opts.proposal.skillSlug,
                    thesis: opts.proposal.rationale,
                });
                const targetUser = getActiveUsername();
                publishRealOrderTrade(logged);
                void Promise.all([
                    import('../../../services/paper/paperIndicatorSnapshot'),
                    import('../../../services/learning/trainingArchive'),
                ]).then(async ([snapMod, archMod]) => {
                    const snap = await snapMod.captureLiveIndicatorSnapshot({
                        symbol: res.symbol,
                        side: res.side === 'buy' ? 'long' : 'short',
                        refPrice: res.price ?? previewDraft.price ?? previewDraft.referencePrice,
                        stopLoss: previewDraft.stopLoss,
                        asOfMs: res.executedAt,
                    });
                    const enriched = snap ? { ...logged, indicatorsAtEntry: snap } : logged;
                    await archMod.upsertTrainingRecords([archMod.trainingRecordFromLoggedTrade(enriched)], targetUser);
                }).catch(() => { /* best-effort entry snapshot archival */ });
            }
            setPreview(null);
            setPreviewDraft(null);
            setDrawerOpen(false);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            setPreview(null);
            setPreviewDraft(null);
        } finally {
            setBusy(false);
        }
    };

    return {
        hasExchange: connections.length > 0,
        connections,
        activeConn,
        selectedId: activeConn?.id ?? selectedId,
        setSelectedId: handleSelectConnection,
        orderType,
        setOrderType: handleSelectOrderType,
        qtyText,
        setQtyText,
        levText,
        setLevText,
        drawerOpen,
        setDrawerOpen,
        openDrawer,
        preview,
        setPreview,
        receipt,
        error,
        busy,
        handlePreview,
        handleConfirm,
    };
};

export const LiveExecuteButton: React.FC<{
    planMode: boolean;
    refused?: string;
    guardBlock: string | null;
    live: ReturnType<typeof useLiveExchangeExecution>;
}> = ({ planMode, refused, guardBlock, live }) => {
    if (!live.hasExchange || !live.activeConn) return null;
    const isLive = live.activeConn.mode === 'live';
    return (
        <button
            type="button"
            data-testid="proposal-live-execute"
            disabled={planMode || !!refused || !!guardBlock || !!live.receipt?.ok}
            onClick={() => (live.drawerOpen ? live.setDrawerOpen(false) : live.openDrawer())}
            title={`Review & approve a ${isLive ? 'LIVE' : 'Demo'} order on ${live.activeConn.label}`}
            className="h-7 rounded-control border border-hairline bg-zinc-800 px-2.5 text-ui-dense font-medium text-zinc-100 transition-colors hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
        >
            {live.receipt?.ok ? 'Sent' : isLive ? 'Live order…' : 'Demo order…'}
        </button>
    );
};

const STOP_STATUS_TEXT: Record<StopLossStatus, string> = {
    confirmed: 'Stop-loss is live on the exchange.',
    unconfirmed: 'Stop-loss not confirmed. Check it on the exchange.',
    missing: 'No stop-loss on this position. Set one on the exchange now.',
};

export const LiveExecutionDrawer: React.FC<{
    live: ReturnType<typeof useLiveExchangeExecution>;
}> = ({ live }) => {
    if (!live.drawerOpen && !live.receipt) return null;
    return (
        <div className="mt-2 space-y-2">
            {live.drawerOpen && live.activeConn && (
                <div className="rounded-bubble border border-hairline bg-surface-page p-3 space-y-2.5" data-testid="proposal-live-drawer">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-ui-xs font-semibold text-zinc-100">
                            Approve exchange order — {live.activeConn.mode === 'live' ? 'LIVE FUNDS' : 'DEMO FUNDS'}
                        </span>
                        <span className="font-figure text-ui-2xs text-zinc-500">
                            Your explicit approval is required
                        </span>
                    </div>

                    {!live.preview ? (
                        <>
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-figure text-ui-xs">
                                <label className="block space-y-1">
                                    <span className="text-ui-2xs text-zinc-500">Exchange</span>
                                    <select
                                        value={live.selectedId}
                                        onChange={e => live.setSelectedId(e.target.value)}
                                        aria-label="Target exchange connection"
                                        className="w-full rounded-control border border-hairline bg-surface-panel px-2 py-1 text-zinc-100"
                                    >
                                        {live.connections.map(c => (
                                            <option key={c.id} value={c.id}>
                                                {c.label} ({c.mode.toUpperCase()})
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <label className="block space-y-1">
                                    <span className="text-ui-2xs text-zinc-500">Type</span>
                                    <select
                                        value={live.orderType}
                                        onChange={e => live.setOrderType(e.target.value as 'market' | 'limit')}
                                        aria-label="Order type"
                                        className="w-full rounded-control border border-hairline bg-surface-panel px-2 py-1 text-zinc-100"
                                    >
                                        <option value="market">Market</option>
                                        <option value="limit">Limit</option>
                                    </select>
                                </label>
                                <label className="block space-y-1">
                                    <span className="text-ui-2xs text-zinc-500">Quantity</span>
                                    <input
                                        type="number"
                                        step="any"
                                        min="0"
                                        placeholder="Enter qty"
                                        value={live.qtyText}
                                        onChange={e => live.setQtyText(e.target.value)}
                                        aria-label="Order quantity"
                                        className="w-full rounded-control border border-hairline bg-surface-panel px-2 py-1 text-zinc-100"
                                    />
                                </label>
                                <label className="block space-y-1">
                                    <span className="text-ui-2xs text-zinc-500">Leverage (max {live.activeConn.maxLeverage}x)</span>
                                    <input
                                        type="number"
                                        min="1"
                                        max={live.activeConn.maxLeverage}
                                        value={live.levText}
                                        onChange={e => live.setLevText(e.target.value)}
                                        aria-label="Order leverage"
                                        className="w-full rounded-control border border-hairline bg-surface-panel px-2 py-1 text-zinc-100"
                                    />
                                </label>
                            </div>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    disabled={live.busy}
                                    data-testid="proposal-live-preview-btn"
                                    onClick={() => { void live.handlePreview(); }}
                                    className="h-7 rounded-control border border-hairline bg-zinc-800 px-3 text-ui-xs font-medium text-zinc-100 hover:bg-zinc-700 disabled:opacity-40"
                                >
                                    {live.busy ? 'Checking risk…' : 'Preview & arm order'}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => live.setDrawerOpen(false)}
                                    className="h-7 rounded-control border border-hairline px-2.5 text-ui-xs text-zinc-400 hover:bg-zinc-800"
                                >
                                    Cancel
                                </button>
                            </div>
                        </>
                    ) : (
                        <div className={`rounded-control border p-2.5 space-y-2 ${live.preview.mode === 'live' ? `${TONE.negative.softBorder} ${TONE.negative.faintSurface}` : 'border-hairline bg-surface-panel'}`} data-testid="proposal-live-confirm-box">
                            <p className="font-figure text-ui-xs text-zinc-200">
                                <span className="font-semibold">{live.preview.mode.toUpperCase()} · {EXCHANGE_VENUES[live.preview.venue].shortName}</span>
                                {' · '}{live.preview.side.toUpperCase()} {live.preview.quantity} {live.preview.symbol} ({live.preview.orderType}, {live.preview.leverage}x)
                                {' · '}est. ${live.preview.estimatedNotionalUsd.toLocaleString('en-US', { minimumFractionDigits: 2 })}
                            </p>
                            <p className="font-figure text-ui-2xs text-zinc-400">
                                Entry {formatLevel(live.preview.price ?? live.preview.referencePrice)}
                                {live.preview.stopLoss !== undefined ? ` · SL ${formatLevel(live.preview.stopLoss)}` : ''}
                                {live.preview.takeProfit !== undefined ? ` · TP ${formatLevel(live.preview.takeProfit)}` : ''}
                            </p>
                            {live.preview.venue === 'binance' && live.preview.orderType === 'limit' && live.preview.takeProfit !== undefined && (
                                <p className="text-ui-2xs text-zinc-400" data-testid="proposal-live-limit-tp-note">
                                    August sends the stop-loss with this order. Add the take-profit on Binance after it fills.
                                </p>
                            )}
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    disabled={live.busy}
                                    data-testid="proposal-live-confirm-btn"
                                    onClick={() => { void live.handleConfirm(); }}
                                    className="h-7 rounded-control border border-hairline bg-zinc-100 px-3 text-ui-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-40"
                                >
                                    {live.busy ? 'Sending…' : `Confirm & send ${live.preview.mode === 'live' ? 'REAL' : 'demo'} order`}
                                </button>
                                <button
                                    type="button"
                                    disabled={live.busy}
                                    onClick={() => live.setPreview(null)}
                                    className="h-7 rounded-control border border-hairline px-2.5 text-ui-xs text-zinc-400 hover:bg-zinc-800"
                                >
                                    Back
                                </button>
                            </div>
                        </div>
                    )}

                    {live.error && (
                        <p role="alert" className={`font-figure text-ui-2xs ${toneClass('negative', 'softText')}`}>
                            {live.error}
                        </p>
                    )}
                </div>
            )}

            {live.receipt && (
                <p
                    data-testid="proposal-live-receipt"
                    role="status"
                    className="rounded-control border border-hairline bg-surface-page px-2 py-1 font-figure text-ui-2xs text-zinc-300"
                >
                    {live.receipt.ok
                        ? `Submitted · ${EXCHANGE_VENUES[live.receipt.venue].shortName} (${live.receipt.mode.toUpperCase()}) #${live.receipt.orderId}${live.receipt.warnings.length ? ` — ${live.receipt.warnings.join('; ')}` : ''}`
                        : `Refused · ${live.receipt.error ?? 'Order rejected'}`}
                </p>
            )}
            {live.receipt?.ok && live.receipt.stopLossStatus && (
                <p
                    data-testid="proposal-live-stop-status"
                    role={live.receipt.stopLossStatus === 'confirmed' ? 'status' : 'alert'}
                    className={`font-figure text-ui-2xs ${live.receipt.stopLossStatus === 'confirmed' ? 'text-zinc-400' : toneClass('negative', 'softText')}`}
                >
                    {STOP_STATUS_TEXT[live.receipt.stopLossStatus]}
                </p>
            )}
        </div>
    );
};
