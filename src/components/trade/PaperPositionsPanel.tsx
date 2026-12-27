/**
 * The paper trades under the chart: a strip with the live profit, and a drawer with open trades, waiting orders and finished
 * trades. The percentage is profit over margin (ROE), as exchanges show it.
 */
import React, { useState } from 'react';
import { usePaperBook } from '../../hooks/usePaperBook';
import type { PaperPosition } from '../../services/paper/paperCore';
import {
    EXIT_LABEL, levelRoePct, openPaperReadout, OUTCOME_LABEL, paperTradeResults, progressToTarget,
    signedPct, signedR, signedUsd, type PaperTradeResult,
} from '../../services/paper/paperReadout';
import { evaluateOpenPositionHealth } from '../../services/paper/paperEarlyExit';
import { computeCorrelatedPortfolioHeat } from '../../services/paper/preTradeHooksCore';
import { fmtPrice, priceDecimals } from '../../utils/formatters';
import { outcomeChip, outcomeText } from '../../utils/outcomeTone';
import { toneClass } from '../../utils/runStatus';
import { display } from '../../utils/symbol';

const HISTORY_ROWS = 50;
type Tab = 'open' | 'orders' | 'history';

const usd = (n: number): string => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** A price below a cent needs more decimals, or two close prices look the same. */
const price = (n: number): string => (n > 0 && n < 0.01 ? n.toFixed(priceDecimals(n)) : fmtPrice(n));
const when = (ms: number): string => new Date(ms).toLocaleString('en-US', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

interface LevelTrade { side: 'long' | 'short'; entry: number; leverage: number }
/** A stop or target with its result at the trade's leverage, such as `0.04907 (-4.30%)`. */
const level = (t: LevelTrade, at: number): string => {
    const roe = levelRoePct(t.side, t.entry, at, t.leverage);
    return roe === null ? price(at) : `${price(at)} (${signedPct(roe)})`;
};
/** The hover text: what the percentages mean, with the price move behind each one. */
const levelsTitle = (t: LevelTrade, levels: readonly number[]): string =>
    `Profit or loss on your margin at ${t.leverage}x, before fees. Price move: ${levels
        .map(at => `${price(at)} ${signedPct(levelRoePct(t.side, t.entry, at, 1))}`).join(' · ')}`;

const Field: React.FC<{ label: string; children: React.ReactNode; className?: string; wide?: boolean; title?: string }> = ({ label, children, className = 'text-zinc-300', wide = false, title }) => (
    <div className={`min-w-0 ${wide ? 'col-span-2' : ''}`.trim()} title={title}>
        <dt className="text-ui-2xs text-zinc-500">{label}</dt>
        <dd className={`truncate font-figure text-ui-xs ${className}`}>{children}</dd>
    </div>
);

const Side: React.FC<{ side: 'long' | 'short'; leverage: number }> = ({ side, leverage }) => (
    <span className={`rounded-badge px-1.5 py-0.5 text-ui-2xs ${side === 'long' ? outcomeChip('win') : outcomeChip('loss')}`}>
        {side === 'long' ? 'Long' : 'Short'} {leverage}x
    </span>
);

interface OpenRowProps {
    position: PaperPosition;
    mark: number | undefined;
    closing: boolean;
    busy: boolean;
    onClose: (closePct?: number, closeReason?: string) => void;
    onMoveToBe: () => void;
    onShow: () => void;
}

const OpenRow: React.FC<OpenRowProps> = ({ position: p, mark, closing, busy, onClose, onMoveToBe, onShow }) => {
    const readout = openPaperReadout(p, mark);
    const progress = progressToTarget(p, mark);
    const health = evaluateOpenPositionHealth(p, mark);
    const trade: LevelTrade = { side: p.side, entry: p.entryPrice, leverage: p.leverage };
    return (
        <li data-testid={`paper-position-${p.id}`} className="border-b border-hairline px-3 py-2.5 last:border-b-0">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
                <div className="flex min-w-0 items-center gap-2">
                    <button
                        type="button"
                        title="Show this coin on the chart"
                        onClick={onShow}
                        className="h-6 rounded-control px-1 text-ui-dense font-semibold text-zinc-100 transition-colors hover:bg-white/[0.06]"
                    >
                        {display(p.symbol)}
                    </button>
                    <Side side={p.side} leverage={p.leverage} />
                </div>
                <div className="flex items-center gap-4">
                    <div className={`text-right font-figure ${outcomeText(readout?.outcome)}`} data-testid={`paper-position-pnl-${p.id}`}>
                        {readout ? (
                            <>
                                <span className="text-ui-base font-semibold" title="Unrealized profit, before fees and funding">{signedUsd(readout.usd)}</span>
                                <span className="ml-2 text-ui-base font-semibold" title="Profit compared with the margin you put in">
                                    {signedPct(readout.roePct)}
                                </span>
                                <span className="ml-2 text-ui-2xs text-zinc-500" title="Profit compared with the amount at risk">{signedR(readout.r)}</span>
                            </>
                        ) : <span className="text-ui-xs">Waiting for a live price</span>}
                    </div>
                    <div className="flex items-center gap-1.5">
                        {health.canMoveToBreakEven && (
                            <button
                                type="button"
                                data-testid={`paper-position-be-${p.id}`}
                                aria-label={`Move ${display(p.symbol)} stop to break-even`}
                                title="Move stop loss to entry price (break-even)"
                                disabled={busy}
                                onClick={onMoveToBe}
                                className="h-6 shrink-0 rounded-control border border-hairline bg-surface-panel px-2 text-ui-2xs text-zinc-200 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                            >
                                SL → BE
                            </button>
                        )}
                        <button
                            type="button"
                            data-testid={`paper-position-close-half-${p.id}`}
                            aria-label={`Close 50% of ${display(p.symbol)} ${p.side}`}
                            title="Trim 50% early at current market price"
                            disabled={busy}
                            onClick={() => onClose(50, health.profitFading ? 'Profit fading before TP' : 'Early partial close')}
                            className="h-6 shrink-0 rounded-control border border-hairline bg-surface-panel px-2 text-ui-2xs text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                            50%
                        </button>
                        <button
                            type="button"
                            data-testid={`paper-position-close-${p.id}`}
                            aria-label={`Close ${display(p.symbol)} ${p.side}`}
                            disabled={busy}
                            onClick={() => onClose()}
                            className="h-6 shrink-0 rounded-control bg-zinc-800 px-2 text-ui-2xs text-zinc-200 transition-colors hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                            {closing ? 'Closing…' : 'Close'}
                        </button>
                    </div>
                </div>
            </div>
            {(health.profitFading || health.armedRules.length > 0) && (
                <div className="mt-1.5 flex flex-wrap items-center gap-2 font-figure text-ui-2xs">
                    {health.profitFading && health.peakR !== null && health.givebackPct !== null && (
                        <span className={`rounded-badge px-1.5 py-0.5 ${toneClass('negative', 'surface')} ${toneClass('negative')}`}>
                            Profit fading · peak +{health.peakR.toFixed(1)}R (−{health.givebackPct}%)
                        </span>
                    )}
                    {health.armedRules.map(rule => (
                        <span key={rule} className="rounded-badge border border-hairline bg-surface-panel px-1.5 py-0.5 text-zinc-400">
                            Auto-exit: {rule}
                        </span>
                    ))}
                </div>
            )}
            <dl className="mt-2 grid grid-cols-[repeat(auto-fit,minmax(120px,1fr))] gap-x-4 gap-y-2">
                <Field label="Entry">{price(p.entryPrice)}</Field>
                <Field label="Price now">{mark === undefined ? '—' : price(mark)}</Field>
                <Field
                    label="Stop"
                    className={toneClass((levelRoePct(p.side, p.entryPrice, p.stopLoss, p.leverage) ?? -1) >= 0 ? 'positive' : 'negative')}
                    title={levelsTitle(trade, [p.stopLoss])}
                >
                    {level(trade, p.stopLoss)}
                </Field>
                <Field label="Targets" wide className={toneClass('positive')} title={p.takeProfits.length > 0 ? levelsTitle(trade, p.takeProfits) : undefined}>
                    {p.takeProfits.map(tp => level(trade, tp)).join(' / ') || '—'}
                </Field>
                <Field label="Size">{usd(p.qty * p.entryPrice)}</Field>
                <Field label="Margin">{usd(p.marginUsd)}</Field>
                <Field label="Liquidation">{price(p.liquidationPrice)}</Field>
                <Field label="To next target">{progress === null ? '—' : `${progress.toFixed(0)}%`}</Field>
            </dl>
        </li>
    );
};

const HistoryRow: React.FC<{ trade: PaperTradeResult; onShow: () => void }> = ({ trade, onShow }) => {
    const last = trade.exits[0];
    const parts = trade.exits.length;
    return (
        <li className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-hairline px-3 py-2 last:border-b-0" data-testid="paper-history-row">
            <span className={`rounded-badge px-1.5 py-0.5 text-ui-2xs font-semibold ${trade.stillOpen ? 'bg-zinc-800 text-zinc-300' : outcomeChip(trade.outcome)}`}>
                {trade.stillOpen ? 'Part closed' : OUTCOME_LABEL[trade.outcome]}
            </span>
            <button
                type="button"
                title="Show this coin on the chart"
                onClick={onShow}
                className="h-6 rounded-control px-1 text-ui-xs text-zinc-200 transition-colors hover:bg-white/[0.06]"
            >
                {display(last.symbol)}
            </button>
            <span className="text-ui-2xs text-zinc-500">{last.side === 'long' ? 'Long' : 'Short'} {last.leverage}x</span>
            <span className="font-figure text-ui-xs text-zinc-400">{price(last.entryPrice)} → {price(trade.exitPrice)}{parts > 1 ? ' average' : ''}</span>
            <span className="text-ui-2xs text-zinc-500">{EXIT_LABEL[last.exitReason]}{parts > 1 ? ` · ${parts} exits` : ''} · {when(last.closedAt)}</span>
            <span className={`ml-auto font-figure text-ui-xs font-semibold ${outcomeText(trade.outcome)}`}>
                {signedUsd(trade.usd)} · {signedPct(trade.roePct)}
            </span>
        </li>
    );
};

interface PaperPositionsPanelProps {
    username: string;
    onChangeSymbol: (symbol: string) => void;
}

const PaperPositionsPanel: React.FC<PaperPositionsPanelProps> = ({ username, onChangeSymbol }) => {
    const { account, marks, closingId, note, close, moveStopToBreakEven } = usePaperBook(username);
    const [open, setOpen] = useState(false);
    const [tab, setTab] = useState<Tab>('open');
    if (!account) return null;
    const { positions, pendingOrders, closedTrades } = account;
    if (!account.config.enabled && positions.length + pendingOrders.length + closedTrades.length === 0) return null;

    const readouts = positions.map(p => openPaperReadout(p, marks[p.symbol]));
    const priced = readouts.every(r => r !== null);
    const total = readouts.reduce((sum, r) => sum + (r?.usd ?? 0), 0);
    const margin = positions.reduce((sum, p) => sum + p.marginUsd, 0);
    const equityNow = account.cashBalanceUsd + total;
    const equityBase = equityNow > 0 ? equityNow : account.cashBalanceUsd;
    const betaHeat = positions.length > 0 && equityBase > 0
        ? computeCorrelatedPortfolioHeat({
            positions: positions.map(p => ({ symbol: p.symbol, side: p.side, riskUsd: p.riskUsd })),
            equityUsd: equityBase,
        })
        : null;
    const history = paperTradeResults(account);
    const finished = history.filter(t => !t.stillOpen);
    const wins = finished.filter(t => t.outcome === 'win').length;
    const losses = finished.filter(t => t.outcome === 'loss').length;
    const tabs: Array<{ id: Tab; label: string }> = [
        { id: 'open', label: `Open (${positions.length})` },
        { id: 'orders', label: `Waiting limits (${pendingOrders.length})` },
        { id: 'history', label: `History (${history.length})` },
    ];
    const empty = (text: string): React.ReactNode => <p className="px-3 py-4 text-ui-xs text-zinc-500">{text}</p>;

    return (
        <section aria-label="Paper trades" data-testid="paper-positions" className="shrink-0 border-t border-hairline bg-surface-page">
            <button
                type="button"
                onClick={() => setOpen(v => !v)}
                aria-expanded={open}
                data-testid="paper-positions-strip"
                className="flex h-[28px] w-full items-center gap-2 px-3 text-ui-dense text-zinc-400 transition-colors hover:text-zinc-200"
            >
                <span className="shrink-0">Paper trades · <span className="text-zinc-500">{positions.length} open</span></span>
                {positions.length > 0 && (
                    <span className={`truncate font-figure ${priced ? outcomeText(total > 0 ? 'win' : total < 0 ? 'loss' : 'even') : 'text-zinc-500'}`} data-testid="paper-positions-total">
                        {priced ? `${signedUsd(total)} (${signedPct(margin > 0 ? (total / margin) * 100 : null)})` : 'waiting for a live price'}
                    </span>
                )}
                {betaHeat && (
                    <span
                        data-testid="paper-beta-heat"
                        title={betaHeat.byPosition.map(b => `${b.symbol} ${b.side} ${b.signedHeatPct > 0 ? '+' : ''}${b.signedHeatPct.toFixed(2)}% (β${b.beta.toFixed(2)})`).join(' · ')}
                        className="ml-auto hidden sm:inline shrink-0 font-figure text-ui-2xs text-zinc-500"
                    >
                        BTC-β heat {betaHeat.currentNetBetaHeatPct > 0 ? '+' : ''}{betaHeat.currentNetBetaHeatPct.toFixed(2)}%
                    </span>
                )}
                <span className={`${betaHeat ? '' : 'ml-auto '}text-zinc-500`} aria-hidden="true">{open ? '▾' : '▴'}</span>
            </button>
            <div className="motion-accordion" data-open={open ? 'true' : 'false'}>
                <div>
                    {open && (
                        <div className="flex max-h-[260px] flex-col border-t border-hairline" data-testid="paper-positions-drawer">
                            <div className="flex shrink-0 flex-wrap items-center gap-1 px-2 py-1.5">
                                {tabs.map(t => (
                                    <button
                                        key={t.id}
                                        type="button"
                                        aria-pressed={tab === t.id}
                                        data-testid={`paper-tab-${t.id}`}
                                        onClick={() => setTab(t.id)}
                                        className={`h-6 rounded-control px-2 text-ui-xs transition-colors ${tab === t.id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}
                                    >
                                        {t.label}
                                    </button>
                                ))}
                                {finished.length > 0 && (
                                    <span className="ml-auto px-1 font-figure text-ui-2xs text-zinc-500" data-testid="paper-win-loss">
                                        {wins} {wins === 1 ? 'win' : 'wins'} · {losses} {losses === 1 ? 'loss' : 'losses'}
                                    </span>
                                )}
                            </div>
                            {note && <p role="status" className="shrink-0 px-3 pb-1.5 text-ui-2xs text-zinc-400" data-testid="paper-positions-note">{note}</p>}
                            <div className="min-h-0 overflow-y-auto custom-scrollbar">
                                {tab === 'open' && (positions.length === 0 ? empty('No open paper trades.') : (
                                    <ul>
                                        {positions.map(p => (
                                            <OpenRow
                                                key={p.id}
                                                position={p}
                                                mark={marks[p.symbol]}
                                                closing={closingId === p.id}
                                                busy={closingId !== null}
                                                onClose={(pct, reason) => { void close(p.id, p.symbol, pct, reason); }}
                                                onMoveToBe={() => { void moveStopToBreakEven(p.id, p.symbol, p.entryPrice); }}
                                                onShow={() => onChangeSymbol(p.symbol)}
                                            />
                                        ))}
                                    </ul>
                                ))}
                                {tab === 'orders' && (pendingOrders.length === 0 ? empty('No limits waiting to fill.') : (
                                    <ul>
                                        {pendingOrders.map(o => {
                                            const trade: LevelTrade = { side: o.side, entry: o.limitPrice, leverage: o.leverage };
                                            return (
                                                <li key={o.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-hairline px-3 py-2 last:border-b-0">
                                                    <span className="text-ui-xs text-zinc-200">{display(o.symbol)}</span>
                                                    <Side side={o.side} leverage={o.leverage} />
                                                    <span className="font-figure text-ui-xs text-zinc-400" title={levelsTitle(trade, [o.stopLoss, ...o.takeProfits])}>
                                                        Limit {price(o.limitPrice)} · stop {level(trade, o.stopLoss)} · targets {o.takeProfits.map(tp => level(trade, tp)).join(' / ') || '—'}
                                                    </span>
                                                </li>
                                            );
                                        })}
                                    </ul>
                                ))}
                                {tab === 'history' && (history.length === 0 ? empty('No finished paper trades yet.') : (
                                    <ul>
                                        {history.slice(0, HISTORY_ROWS).map(t => (
                                            <HistoryRow key={t.positionId} trade={t} onShow={() => onChangeSymbol(t.exits[0].symbol)} />
                                        ))}
                                    </ul>
                                ))}
                            </div>
                        </div>
                    )}
                </div>
            </div>
        </section>
    );
};

export default React.memo(PaperPositionsPanel);
