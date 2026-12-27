/**
 * TradeLogRow — one journal entry as a scan line: what was traded and how it
 * ended on the left, the plan it was traded on at the right. Clicking it
 * NAVIGATES to the full trade detail (with its own Back button).
 *
 * The row used to leave its right half empty, so comparing two plans meant
 * opening both. Entry, stop and target now sit in fixed columns, so they read
 * down the list. A trade with no levels shows none rather than three dashes.
 */
import React from 'react';
import { LoggedTrade, TradeOutcome } from '../../types';
import { ChevronRightIcon } from '../shared/Icons';
import StatusPill, { VerdictReviewPill, type PillTone } from '../ui/StatusPill';
import { countedOutcome, countedR } from '../../utils/countedResult';
import { captureEfficiencyPct } from '../../utils/disciplineAnalytics';
import { tradeTaughtLesson } from '../../utils/journalProvenance';
import { fmtRiskReward, fmtSignedR, plannedRiskRewardFromAnalysis } from '../../utils/riskReward';
import { phtDayYear } from '../../utils/timezone';
import { formatLevel } from '../../utils/verdictLevels';
import { isSimulatedTrade } from '../../services/tracking/paperExecution';
import { LEGACY_PAPER_STRATEGY } from '../../services/paper/paperJournal';
import { summarizePaperOutcome } from '../../services/paper/paperExcursion';

const OUTCOME_PILL: { [key in TradeOutcome]?: { tone: PillTone; text: string } } = {
    [TradeOutcome.WIN]: { tone: 'up', text: 'Win' },
    [TradeOutcome.LOSS]: { tone: 'down', text: 'Loss' },
    [TradeOutcome.BREAKEVEN]: { tone: 'neutral', text: 'Break-even' },
    [TradeOutcome.PENDING]: { tone: 'info', text: 'Open' },
    [TradeOutcome.ENTRY_NOT_HIT]: { tone: 'neutral', text: 'No entry' },
    [TradeOutcome.SKIPPED]: { tone: 'neutral', text: 'Skipped' },
};

export const OutcomeBadge: React.FC<{ outcome: TradeOutcome }> = ({ outcome }) => {
    const pill = OUTCOME_PILL[outcome];
    return pill ? <StatusPill tone={pill.tone} kicker>{pill.text}</StatusPill> : null;
};

const signed = (n: number, text: string): string => `${n >= 0 ? '+' : ''}${text}`;

const PlanColumn: React.FC<{ label: string; value: string }> = ({ label, value }) => (
    <span className="flex w-24 flex-col items-end">
        <span className="text-ui-2xs text-zinc-600">{label}</span>
        <span className="max-w-full truncate font-figure text-ui-dense tabular-nums text-zinc-300" title={value}>{value}</span>
    </span>
);

const TradeLogRowImpl: React.FC<{
    trade: LoggedTrade;
    onOpenDetail: (id: string) => void;
    isSelected: boolean;
    onSelect: (id: string) => void;
    isInsight: boolean;
}> = ({ trade, onOpenDetail, isSelected, onSelect, isInsight }) => {
    const { analysis, timestamp, pnlPercent, pnlAmount } = trade;
    const coinName = analysis?.coinName || 'Unknown';
    const direction = analysis?.direction || 'Neutral';
    // The class the type filter sorts on, shown so the filter can be checked
    // by eye. Same glyph the chips use, one vocabulary.
    const tradeType = trade.tradeType || analysis?.tradeType;
    const rawStrategy = (analysis?.activeStrategies || [])[0] || analysis?.strategy || '';
    const cleanedStrategy = rawStrategy === LEGACY_PAPER_STRATEGY ? '' : rawStrategy;
    const strategy = cleanedStrategy && !/\*\*|FINAL TRADE PLAN|#\s/.test(cleanedStrategy)
        ? cleanedStrategy
        : (analysis?.detectedPatternFamily || '');
    const effectivePnlPct = (() => {
        if (typeof pnlPercent === 'number' && Number.isFinite(pnlPercent)) return pnlPercent;
        const p = trade.paper;
        const lev = trade.leverage;
        if (!p || typeof lev !== 'number' || !Number.isFinite(lev) || lev <= 0) return undefined;
        const closedQty = p.closedQty ?? p.qty;
        const margin = closedQty > 0 && p.entryPrice > 0 ? (closedQty * p.entryPrice) / lev : 0;
        return margin > 0 ? Math.round((p.netPnlUsd / margin) * 10000) / 100 : undefined;
    })();
    const fmtDollar = (amt: number): string => {
        const abs = Math.abs(amt);
        const digits = abs < 100 ? 2 : 0;
        const formatted = abs.toLocaleString('en-US', {
            style: 'currency',
            currency: 'USD',
            minimumFractionDigits: digits,
            maximumFractionDigits: digits,
        });
        const sign = Number(abs.toFixed(digits)) === 0 ? '' : amt > 0 ? '+' : '-';
        return `${sign}${formatted}`;
    };
    const fmtPct = (pct: number): string => {
        const abs = Math.abs(pct);
        const digits = abs > 0 && abs < 1 ? 2 : 1;
        const sign = Number(abs.toFixed(digits)) === 0 ? '' : pct > 0 ? '+' : '-';
        return `${sign}${abs.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`;
    };
    const finitePnlAmount = typeof pnlAmount === 'number' && Number.isFinite(pnlAmount) ? pnlAmount : undefined;
    const pnlLabel = finitePnlAmount !== undefined && effectivePnlPct !== undefined
        ? `${fmtDollar(finitePnlAmount)} (${fmtPct(effectivePnlPct)})`
        : finitePnlAmount !== undefined
            ? fmtDollar(finitePnlAmount)
            : effectivePnlPct !== undefined
                ? fmtPct(effectivePnlPct)
                : null;
    // Skill vs tide: alpha against holding the benchmark over the same window.
    // Only rendered when the settle actually produced a number.
    const alphaLabel = trade.benchmark && Number.isFinite(trade.benchmark.alphaPct)
        ? `α ${signed(trade.benchmark.alphaPct, `${trade.benchmark.alphaPct.toFixed(1)}%`)}`
        : null;
    // How much of the move was kept; only once a measured excursion exists.
    const capture = captureEfficiencyPct(trade);
    const paperSummary = trade.paper ? summarizePaperOutcome(trade) : null;
    const r = trade.paper ? countedR(trade) : undefined;
    const paperR = r === undefined ? null : fmtSignedR(r);
    const thesisPreview = trade.paper?.thesis?.trim() || '';
    const meta = [
        direction,
        tradeType ? `${tradeType === 'scalp' ? '◆' : '◇'} ${tradeType}` : null,
        strategy || null,
        paperSummary?.rowTag || null,
        phtDayYear(timestamp),
        pnlLabel,
        paperR,
        alphaLabel,
        capture !== null ? `cap ${capture.toFixed(0)}%` : null,
    ].filter(Boolean).join(' · ');

    const entry = analysis?.entryPoints?.[0]?.price;
    const stop = analysis?.stopLoss;
    const target = analysis?.takeProfit?.[0]?.price;
    const hasPlan = Boolean(entry || stop || target);
    const displayRr = plannedRiskRewardFromAnalysis(analysis);

    const isReadOnlyRow = trade.id.startsWith('profile:') || trade.id.startsWith('paper-open:') || trade.id.startsWith('paper-closed:');

    return (
        <div className={`flex items-center gap-3 px-5 py-3 transition-colors hover:bg-zinc-800/80 ${isSelected ? 'bg-zinc-800' : ''}`}>
            <input
                type="checkbox"
                checked={isReadOnlyRow ? false : isSelected}
                disabled={isReadOnlyRow}
                onChange={() => { if (!isReadOnlyRow) onSelect(trade.id); }}
                title={isReadOnlyRow ? 'Switch to this profile to select stored journal rows' : undefined}
                aria-label={`Select ${coinName} ${direction}, ${phtDayYear(timestamp)}`}
                className="form-checkbox hit-target cursor-pointer rounded-badge border border-zinc-600 bg-surface-page text-zinc-300 hover:border-zinc-400 focus-visible:ring-zinc-500 disabled:cursor-not-allowed disabled:opacity-30"
            />
            <button type="button" onClick={() => onOpenDetail(trade.id)} className="flex min-w-0 flex-1 items-center gap-4 text-left">
                <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-ui-base font-medium text-zinc-100" title={coinName}>{coinName}</span>
                        {trade.profileUsername && (
                            <span
                                data-testid="trade-log-profile-badge"
                                className="shrink-0 rounded-control border border-hairline bg-surface-page px-1.5 py-0.5 text-ui-2xs font-medium text-zinc-300"
                            >
                                {trade.profileUsername}
                            </span>
                        )}
                        <OutcomeBadge outcome={countedOutcome(trade)} />
                        {(trade.paperStillOpen || trade.exchangeStillOpen) && (
                            <span
                                data-testid="trade-log-partial-badge"
                                title="Part of this trade is still open. The result can still change."
                                className="rounded-control border border-hairline bg-white/[0.04] px-1.5 py-0.5 font-figure text-ui-2xs text-zinc-300"
                            >
                                Partial
                            </span>
                        )}
                        {isSimulatedTrade(trade) && (
                            <span
                                data-testid="trade-log-simulated-badge"
                                className="rounded-control border border-hairline bg-white/[0.04] px-1.5 py-0.5 font-figure text-ui-2xs text-zinc-300"
                            >
                                Simulated
                            </span>
                        )}
                        {analysis?.verdictReview && <VerdictReviewPill reason={analysis.verdictReview.reason} />}
                        {isInsight && <span className="text-ui-xs first-letter:uppercase text-zinc-500">memory</span>}
                    </span>
                    <span className="mt-0.5 block truncate text-ui-sm tabular-nums text-zinc-500" title={meta}>{meta}</span>
                    {thesisPreview && (
                        <span className="mt-0.5 block truncate text-ui-xs text-zinc-400" title={thesisPreview}>
                            {thesisPreview}
                        </span>
                    )}
                </span>
                {hasPlan && (
                    <span data-testid="trade-log-plan" className="hidden shrink-0 items-center gap-3 md:flex">
                        <PlanColumn label="Entry" value={formatLevel(entry)} />
                        <PlanColumn label="Stop" value={formatLevel(stop)} />
                        <PlanColumn label="Target" value={formatLevel(target)} />
                        <span className="flex w-12 flex-col items-end">
                            <span className="text-ui-2xs text-zinc-600">R:R</span>
                            <span className="font-figure text-ui-dense tabular-nums text-zinc-300">
                                {displayRr !== undefined ? fmtRiskReward(displayRr, 1) : '—'}
                            </span>
                        </span>
                    </span>
                )}
                <ChevronRightIcon className="h-4 w-4 shrink-0 text-zinc-600" aria-hidden="true" />
            </button>
            {tradeTaughtLesson(trade) && (
                // O-77: a settled trade that wrote a post-mortem says so, and
                // the link lands on the detail view where the lesson is read.
                <button
                    type="button"
                    data-testid="trade-log-lesson-link"
                    onClick={() => onOpenDetail(trade.id)}
                    title="Open the lesson this trade's settlement wrote"
                    className="inline-flex h-6 min-w-6 shrink-0 items-center rounded-control px-2 text-ui-xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                >
                    Lesson →
                </button>
            )}
        </div>
    );
};

/** Memoized: the journal can hold hundreds of rows and the list re-renders on
 *  every selection and filter change. */
export const TradeLogRow = React.memo(TradeLogRowImpl);
