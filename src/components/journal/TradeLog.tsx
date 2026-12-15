
import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { Virtuoso } from 'react-virtuoso';
import {AlertTriangle, Bookmark, ShieldAlert, X, Zap, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, TrashIcon, StarIcon, LoadingIcon, FileTextIcon} from '../shared/Icons';
import { LoggedTrade, TradeOutcome } from '../../types';

import ImageViewerModal from '../modals/ImageViewerModal';
import { EmptyState } from '../ui/EmptyState';
import StatusPill, { VerdictReviewPill, type PillTone } from '../ui/StatusPill';
import { defaultLeverage } from '../../utils/conversationUtils';
import { askDesk, askDeskDraft, openSettingsSection } from '../../utils/askDesk';
import { tradeTaughtLesson } from '../../utils/journalProvenance';
import { addChatSystemEntry } from '../../services/trade/chatStore';
import { captureEfficiencyPct } from '../../utils/disciplineAnalytics';
import { toneClass, TONE } from '../../utils/runStatus';
import SetupLifecycleCard from '../analysis/SetupLifecycleCard';
import TrackedPostMortem from './TrackedPostMortem';
import { phtDayYear } from '../../utils/timezone';
import { isSimulatedTrade, formatPaperFillAssumptions, PAPER_EXECUTION_RECEIPT } from '../../services/tracking/paperExecution';

import { SurfaceTitle } from '../ui/SurfaceTitle';
import { Button } from '../ui/Button';
import { TradeLessons } from './TradeLessons';
interface TradeLogContentProps {
    trades: LoggedTrade[];
    onDeleteTrades: (ids: string[]) => void;
    /** Optional while App's wiring lands in the next slice — the raw wipe
     *  button is gone, so no caller needs to supply this today. */
    onClearAllTrades?: () => void;
    /** Undo bridge for the bulk-void gate. Absent until App threads it in;
     *  the gate still writes the audit trail and the chat note. */
    onRestoreTrades?: (trades: LoggedTrade[]) => void;
    modelIdToName: Record<string, string>;
    onUpdateInsights: (ids: string[]) => void;
    isSummarizing?: boolean;
    currentInsightIds: string[];
    /** Optional: the classifier labels automatically, and this is the way to
     *  disagree with it. Mounts that don't offer editing simply omit it. */
    /** Correct a mis-logged outcome from the expanded card. */
    /** Edit PnL (dollar amount + leveraged percent) from the expanded card. */
    /** Active user — scopes the reasoning-record lookup per trade. */
    username?: string;
    onDocumentOpenChange?: (open: boolean) => void;
}

/** The 60-second undo buffer for a confirmed bulk void. `deadline` is an
 *  epoch-ms timestamp so the countdown is derived from wall-clock time, not
 *  from how many interval ticks happened to fire. */
type BulkUndoBuffer = {
    rows: LoggedTrade[];
    reason: string;
    deadline: number;
};

const OutcomeBadge: React.FC<{ outcome: TradeOutcome }> = ({ outcome }) => {
    const tone: { [key in TradeOutcome]?: PillTone } = {
        [TradeOutcome.WIN]: 'up',
        [TradeOutcome.LOSS]: 'down',
        [TradeOutcome.PENDING]: 'info',
        [TradeOutcome.ENTRY_NOT_HIT]: 'neutral',
        [TradeOutcome.SKIPPED]: 'neutral',
    };
    const text: { [key in TradeOutcome]?: string } = {
        [TradeOutcome.WIN]: 'WIN',
        [TradeOutcome.LOSS]: 'LOSS',
        [TradeOutcome.PENDING]: 'OPEN',
        [TradeOutcome.ENTRY_NOT_HIT]: 'NO ENTRY',
        [TradeOutcome.SKIPPED]: 'SKIPPED',
    };
    if (!tone[outcome]) return null;
    return <StatusPill tone={tone[outcome]} kicker>{text[outcome]}</StatusPill>;
};

/**
 * Full-screen trade detail — the drill-down destination when a row is
 * clicked (the old inline expansion dropped the content down inside the
 * list, with no way back but re-clicking). Has an explicit Back button that
 * returns to the trade list.
 */
const TradeDetailView: React.FC<{
    trade: LoggedTrade;
    onBack: () => void;
    modelIdToName: Record<string, string>;
    username?: string;
}> = ({ trade, onBack, modelIdToName, username }) => {
    const { analysis, outcome, timestamp, postMortem, postMortemCreatedAt, postMortemModel, correctedEntry, modelsUsed, geminiModelUsed, deepseekModelUsed, zhipuModelUsed, groqModelUsed, groqNewModelUsed, groqAlt2ModelUsed, openrouterModelUsed, moderatorModel, leverage } = trade;
    const { direction, stopLoss, stopLossPercentage, entryPoints, takeProfit, coinName, invalidationCriteria } = analysis;
    const [viewerImageUrl, setViewerImageUrl] = useState<string | null>(null);
    const safeDirection = direction || 'Neutral';
    // Realized share of the best move the tape offered. Null until the outcome
    // was recorded with a measured excursion window.
    const capture = captureEfficiencyPct(trade);

    // --- Dynamic Mode Styling ---
    const containerClass = "bg-surface-panel/50 border border-zinc-800";

    return (
        <div className="flex flex-col h-full bg-surface-page">
            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
                <div className="px-8 pt-2 pb-16 w-full max-w-4xl mx-auto">
                    <button
                        onClick={onBack}
                        className="flex items-center gap-1.5 text-ui-base text-zinc-400 hover:text-zinc-100 transition-colors mb-8"
                        aria-label="Back to trade list"
                    >
                        <ChevronLeftIcon className="w-4 h-4" aria-hidden="true" /> Back
                    </button>

                    <SurfaceTitle>{coinName}</SurfaceTitle>
                    <p className="text-ui-base text-zinc-500 mt-2 mb-8">
                        {safeDirection}
                        {' · '}
                        {phtDayYear(timestamp)}
                    </p>

                    <div className="mb-4 flex flex-wrap items-center gap-2">
                        <OutcomeBadge outcome={outcome} />
                        {isSimulatedTrade(trade) && (
                            <span
                                data-testid="simulated-badge"
                                className="rounded-control border border-hairline bg-white/[0.04] px-2 py-0.5 font-mono text-ui-xs uppercase tracking-wider text-zinc-300"
                            >
                                Simulated
                            </span>
                        )}
                    </div>
                    {isSimulatedTrade(trade) && (
                        <p
                            data-testid="fill-assumptions"
                            className="mb-4 font-mono text-ui-xs text-zinc-400"
                        >
                            {formatPaperFillAssumptions(trade.fillAssumptions ?? analysis?.fillAssumptions)} · {PAPER_EXECUTION_RECEIPT}
                        </p>
                    )}

                    <details className="mt-10 group">
                        <summary className="cursor-pointer text-ui-base text-zinc-400 hover:text-zinc-200 list-none flex items-center gap-2">
                            <ChevronDownIcon className="w-4 h-4 transition-transform group-open:rotate-180" aria-hidden="true" />
                            Trade setup
                        </summary>
                        <div className={`mt-6 rounded-bubble overflow-hidden ${containerClass}`}>
                        <div className="px-5 py-6 space-y-5">
                            <SetupLifecycleCard analysis={analysis} outcome={outcome} triggeredEntryIndices={trade.triggeredEntryIndices} compact embedded />
                            <div className="grid grid-cols-2 gap-4 text-ui-base pt-2 font-mono tabular-nums">

                                {/* Trade parameters, READ-ONLY (Phase 4, P-6):
                                    the manual outcome / PnL / leverage / class
                                    editors left — the desk's settlement-
                                    correction card is the writer now (parity
                                    probe P-6; the VOID arm deletes). One tap
                                    asks the desk to propose the correction
                                    through its card. */}
                                <div className="col-span-2 flex items-center justify-between bg-surface-page p-3.5 rounded-control border border-zinc-800 mb-1 flex-wrap gap-3">
                                    <span className="text-ui-dense uppercase font-semibold text-zinc-500 tracking-widest">Trade Parameters</span>
                                    <div className="flex items-center gap-2.5 flex-wrap">
                                        <span className="text-ui-sm text-zinc-400">Leverage:</span>
                                        <span className="font-mono font-bold text-zinc-200">{leverage || defaultLeverage()}x</span>
                                        <span className="text-ui-sm text-zinc-400">Class:</span>
                                        <span className="text-ui-sm text-zinc-300">{(trade.tradeType || analysis?.tradeType || 'auto') === 'scalp' ? '◆ scalp' : '◇ swing'}</span>
                                    </div>
                                    <button
                                        type="button"
                                        data-testid="trade-correct-in-chat"
                                        onClick={() => askDesk('correct', { tradeId: trade.id, symbol: coinName, at: timestamp })}
                                        title="Ask the desk to propose the settlement correction (or the void) through its card"
                                        className="rounded-control border border-hairline px-3 py-1.5 text-ui-dense font-medium text-zinc-300 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
                                    >
                                        Correct in chat
                                    </button>
                                </div>

                                <div className="p-4 bg-surface-page rounded-bubble border border-zinc-800">
                                    <span className="text-ui-dense uppercase font-semibold text-zinc-500 block mb-1.5">Entry Zone</span>
                                    <span className="text-zinc-300 font-bold text-ui-base">{(entryPoints || [])[0]?.price || 'N/A'}</span>
                                </div>
                                <div className="p-4 bg-surface-page rounded-bubble border border-zinc-800">
                                    <span className="text-ui-dense uppercase font-semibold text-zinc-500 block mb-1.5">Stop Loss</span>
                                    <div className="flex items-baseline gap-2">
                                        <span className={`${toneClass('negative', 'softText')} font-bold text-ui-base`}>{stopLoss}</span>
                                        {stopLossPercentage && <span className={`${TONE.negative.mutedText} text-ui-2xs`}>{stopLossPercentage}</span>}
                                    </div>
                                </div>
                                <div className="col-span-2 p-4 bg-surface-page rounded-bubble border border-zinc-800">
                                    <span className="text-ui-dense uppercase font-semibold text-zinc-500 block mb-2">Take Profit Targets</span>
                                    <div className="flex flex-wrap gap-2">
                                        {(takeProfit || []).map((tp, i) => (
                                            <div key={i} className={`flex items-center gap-1 ${TONE.positive.faintSurface} px-2 py-1 rounded-control border ${TONE.positive.softBorder}`}>
                                                <span className={`${toneClass('positive', 'softText')} font-bold`}>{tp.price}</span>
                                                {tp.percentage && <span className={`${TONE.positive.mutedText} text-ui-2xs`}>{tp.percentage}</span>}
                                            </div>
                                        ))}
                                    </div>
                                </div>

                                {/* Execution quality, measured from the candles the
                                    position actually occupied. Rendered only once at
                                    least one side exists, so the (large) population
                                    of pre-feature trades stays clean rather than
                                    showing dashes everywhere. */}
                                {(trade.maxAdverseExcursion !== undefined || trade.maxFavorableExcursion !== undefined) && (
                                    <div className="col-span-2 p-4 bg-surface-page rounded-bubble border border-zinc-800" data-testid="trade-excursions">
                                        <span className="text-ui-dense uppercase font-semibold text-zinc-500 block mb-1.5">Held Through</span>
                                        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-ui-base tabular-nums">
                                            <span className="text-zinc-300 tabular-nums">
                                                worst −{trade.maxAdverseExcursion !== undefined ? `${trade.maxAdverseExcursion.toFixed(1)}%` : '—'}
                                                <span className="text-ui-2xs uppercase tracking-wider text-zinc-600"> against</span>
                                            </span>
                                            <span className="text-zinc-300">
                                                best +{trade.maxFavorableExcursion !== undefined ? `${trade.maxFavorableExcursion.toFixed(1)}%` : '—'}
                                                <span className="text-ui-2xs uppercase tracking-wider text-zinc-600"> in favor</span>
                                            </span>
                                            {capture !== null && (
                                                <span className={capture >= 50 ? toneClass('positive', 'softText') : 'text-zinc-300'}>
                                                    {capture.toFixed(0)}%
                                                    <span className="text-ui-2xs uppercase tracking-wider text-zinc-600"> captured</span>
                                                </span>
                                            )}
                                        </div>
                                        <p className="mt-1 text-ui-2xs text-zinc-600">
                                            Leveraged percents over the candles the position actually occupied.
                                        </p>
                                    </div>
                                )}

                                {invalidationCriteria && invalidationCriteria.length > 0 && (
                                    <div className={`col-span-2 p-2.5 ${TONE.negative.faintSurface} rounded-control border ${TONE.negative.softBorder} ${TONE.negative.hoverBorder} transition-colors`}>
                                        <span className={`text-ui-2xs uppercase font-bold ${TONE.negative.mutedText} block mb-1`}>Invalidation Contract</span>
                                        <div className="space-y-1">
                                            {invalidationCriteria.map((c, i) => (
                                                <div key={i} className={`text-ui-xs ${TONE.negative.ink} leading-snug`}>
                                                    <span className={`font-mono font-bold ${toneClass('negative', 'softText')}`}>{c.level}</span>
                                                    <span className={`${TONE.negative.ink}`}> — {c.condition}</span>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {correctedEntry && <div className="col-span-2 bg-zinc-500/10 p-2 rounded-control border border-zinc-500/20 text-zinc-300 font-medium">Corrected Entry: {correctedEntry}</div>}

                                <div className="col-span-2 text-ui-2xs text-zinc-600 pt-3 mt-1 border-t border-hairline flex justify-between uppercase tracking-wider">
                                    <span>Analyst: {(() => {
                                        const usedEntries = modelsUsed && Object.keys(modelsUsed).length > 0 ? Object.entries(modelsUsed) : [];
                                        if (usedEntries.length > 0) {
                                            return usedEntries.map(([, modelId]) => modelIdToName[modelId] ?? modelId).join(' + ');
                                        }
                                        const legacyModels = [geminiModelUsed, deepseekModelUsed, zhipuModelUsed, groqModelUsed, groqNewModelUsed, groqAlt2ModelUsed, openrouterModelUsed].filter(Boolean) as string[];
                                        if (legacyModels.length > 0) {
                                            return legacyModels.map(m => modelIdToName[m] ?? m).join(' + ');
                                        }
                                        // Legacy provenance, not a current feature: a row with no
                                        // modelsUsed and no legacy per-provider fields was
                                        // answered by the ensemble, and saying so keeps the
                                        // old row readable without pretending the panel
                                        // still exists to pick.
                                        return 'Ensemble (legacy)';
                                    })()}</span>
                                    {moderatorModel && <span>Mod (legacy): {modelIdToName[moderatorModel] || 'AI'}</span>}
                                </div>

                                {/* Pattern-memory gate at analysis time — shows when
                                    memory halted / downsized / warned this trade. */}
                                {trade.patternMemoryGate && trade.patternMemoryGate.gateResult !== 'PASS' && (
                                    <div className={`col-span-2 rounded-control border px-3 py-2 ${trade.patternMemoryGate.gateResult === 'HALT'
                                        ? ` ${TONE.negative.strongBorder} ${toneClass('negative', 'surface')}`
                                        : ' border-zinc-500/40 bg-zinc-500/10'}`}>
                                        <span className={`text-ui-2xs font-bold uppercase tracking-widest flex items-center gap-1.5 ${trade.patternMemoryGate.gateResult === 'HALT' ? toneClass('negative') : 'text-zinc-400'}`}>
                                            {trade.patternMemoryGate.gateResult === 'HALT' ? (
                                                <>
                                                    <ShieldAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
                                                    <span>Memory gate: halted</span>
                                                </>
                                            ) : trade.patternMemoryGate.gateResult === 'REDUCE_SIZE' ? (
                                                <>
                                                    <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                                                    <span>Memory gate: reduce size</span>
                                                </>
                                            ) : (
                                                <>
                                                    <Zap className="h-3 w-3 shrink-0" aria-hidden="true" />
                                                    <span>Memory gate: warning</span>
                                                </>
                                            )}
                                        </span>
                                        <p className="text-ui-dense text-zinc-400 mt-1 leading-relaxed">{trade.patternMemoryGate.reason}</p>
                                        {trade.patternMemoryGate.historicalFailures.length > 0 && (
                                            <p className="text-ui-xs text-zinc-500 mt-1">
                                                Matched: {trade.patternMemoryGate.historicalFailures.map(f => `${f.outcome ?? ''}${f.coinName ? ` ${f.coinName}` : ''}${f.direction ? ` ${f.direction}` : ''}`).join(' · ')}
                                            </p>
                                        )}
                                    </div>
                                )}

                                {/* The Model Reasoning panel went with the
                                    debate engine and the reasoning corpus
                                    store: it rendered an empty section on
                                    every trade. */}
                            </div>
                        </div>
                        </div>
                    </details>

                    {/* The post-mortem (E-57 §1). In the open, not behind a
                        fold: it is a sentence about a position the trader took,
                        and the app wrote it — so it shows with the outcome, not
                        one click after it. The note's own first line names the
                        app as its author; the field beside it names the model,
                        because a journal the model can write into must never
                        read as the trader's own handwriting. */}
                    {postMortem?.trim() && (
                        <section className="mt-10" data-testid="trade-post-mortem">
                            <h3 className="text-ui-base font-semibold text-zinc-100 tracking-tight">Post-mortem</h3>
                            <p className="text-ui-2xs font-mono uppercase tracking-widest text-zinc-500 mt-1" data-testid="trade-post-mortem-when">
                                {postMortemCreatedAt ? phtDayYear(postMortemCreatedAt) : 'date not recorded'}
                                {postMortemModel ? ` · ${modelIdToName[postMortemModel] ?? postMortemModel}` : ''}
                            </p>
                            <p className="mt-3 text-ui-base leading-relaxed text-zinc-300 whitespace-pre-wrap">{postMortem}</p>
                        </section>
                    )}

                    {/* The tracker's record. It is separate from the legacy note
                        above on purpose: the note is prose the old settlement
                        path wrote, while this one carries the measured path and
                        the diagnosis, and only exists for trades the tracker
                        followed. A trade with both shows both, with different
                        titles, rather than one record impersonating the other. */}
                    <TrackedPostMortem
                        trade={trade}
                        username={username}
                        modelIdToName={modelIdToName}
                        title={postMortem?.trim() ? 'Tracked post-mortem' : 'Post-mortem'}
                    />

                    <TradeLessons tradeId={trade.id} username={username} />
                </div>
            </div>

            {/* Image Viewer Modal */}
            <ImageViewerModal
                imageUrl={viewerImageUrl}
                onClose={() => setViewerImageUrl(null)}
            />
        </div>
    );
};

/**
 * Compact list row — clicking it NAVIGATES to the full trade detail screen
 * (with its own Back button) instead of expanding inline.
 * Memoized: the journal can hold hundreds of rows and the list re-renders on
 * every selection/filter change. The open-detail handler takes the id so its
 * identity stays stable across parent renders.
 */
const TradeLogRowImpl: React.FC<{
    trade: LoggedTrade;
    onOpenDetail: (id: string) => void;
    isSelected: boolean;
    onSelect: (id: string) => void;
    isInsight: boolean;
}> = ({ trade, onOpenDetail, isSelected, onSelect, isInsight }) => {
    const { analysis, outcome, timestamp, pnlPercent, pnlAmount } = trade;
    const coinName = analysis?.coinName || 'Unknown';
    const direction = analysis?.direction || 'Neutral';
    // The classifier's output used to exist only as something to filter on — a
    // row never showed which class it belonged to, so the filter's result could
    // not be checked by eye. Same glyph the chips use, one vocabulary.
    const tradeType = trade.tradeType || analysis?.tradeType;
    const rawStrategy = (analysis?.activeStrategies || [])[0] || analysis?.strategy || '';
    const strategy = rawStrategy && !/\*\*|FINAL TRADE PLAN|#\s/.test(rawStrategy)
        ? rawStrategy
        : (analysis?.detectedPatternFamily || '');
    const pnlLabel = pnlAmount !== undefined
        ? `${pnlAmount >= 0 ? '+' : ''}${pnlAmount.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })}`
        : pnlPercent !== undefined
            ? `${pnlPercent >= 0 ? '+' : ''}${pnlPercent.toLocaleString('en-US', { maximumFractionDigits: 1 })}%`
            : null;
    // Skill vs tide: alpha against holding the benchmark over the same
    // window. Only rendered when the settle actually produced a number.
    const alphaLabel = trade.benchmark && Number.isFinite(trade.benchmark.alphaPct)
        ? `α ${trade.benchmark.alphaPct >= 0 ? '+' : ''}${trade.benchmark.alphaPct.toFixed(1)}%`
        : null;
    // Compact "how much of the move did I keep" tag; only once the outcome was
    // recorded with a measured excursion window.
    const capture = captureEfficiencyPct(trade);
    const capLabel = capture !== null ? `cap ${capture.toFixed(0)}%` : null;

    return (
        <div className={`flex items-center gap-3 px-5 py-5 hover:bg-zinc-800/80 transition-colors ${isSelected ? 'bg-zinc-800' : ''}`}>
            <div onClick={(e) => e.stopPropagation()}>
                <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => onSelect(trade.id)}
                    className="form-checkbox hit-target bg-surface-page border-zinc-600 text-zinc-300 rounded-control focus-visible:ring-zinc-500 cursor-pointer"
                />
            </div>
            <button type="button" onClick={() => onOpenDetail(trade.id)} className="flex-1 min-w-0 flex items-center gap-3 text-left">
                <FileTextIcon className="w-5 h-5 text-zinc-500 shrink-0" aria-hidden="true" />
                <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                        <span className="text-ui-base font-medium text-zinc-100 truncate" title={coinName}>{coinName}</span>
                        <OutcomeBadge outcome={outcome} />
                        {isSimulatedTrade(trade) && (
                            <span
                                data-testid="trade-log-simulated-badge"
                                className="rounded-control border border-hairline bg-white/[0.04] px-1.5 py-0.5 font-mono text-ui-2xs uppercase tracking-wider text-zinc-300"
                            >
                                Simulated
                            </span>
                        )}
                        {analysis?.verdictReview && (
                            <VerdictReviewPill reason={analysis.verdictReview.reason} />
                        )}
                        {isInsight && <span className="text-ui-xs uppercase tracking-widest text-zinc-500">memory</span>}
                    </div>
                    <p className="text-ui-sm text-zinc-500 mt-1 truncate tabular-nums" title={`${direction}${tradeType ? ` · ${tradeType === 'scalp' ? '◆' : '◇'} ${tradeType}` : ''}${strategy ? ` · ${strategy}` : ''} · ${phtDayYear(timestamp)}${pnlLabel ? ` · ${pnlLabel}` : ''}${alphaLabel ? ` · ${alphaLabel}` : ''}${capLabel ? ` · ${capLabel}` : ''}`}>
                        {direction}{tradeType ? ` · ${tradeType === 'scalp' ? '◆' : '◇'} ${tradeType}` : ''}{strategy ? ` · ${strategy}` : ''} · {phtDayYear(timestamp)}
                        {pnlLabel ? ` · ${pnlLabel}` : ''}
                        {alphaLabel ? ` · ${alphaLabel}` : ''}
                        {capLabel ? ` · ${capLabel}` : ''}
                    </p>
                </div>
                <ChevronRightIcon className="w-4 h-4 text-zinc-600 shrink-0" aria-hidden="true" />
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

const TradeLogRow = React.memo(TradeLogRowImpl);

const TradeLogContent: React.FC<TradeLogContentProps> = ({
    trades, onDeleteTrades, onRestoreTrades, modelIdToName, onUpdateInsights, isSummarizing, currentInsightIds, username,
    onDocumentOpenChange,
}) => {
    // Drill-down navigation: the trade currently on the full detail screen
    // (null = the list is showing).
    const [detailTradeId, setDetailTradeId] = useState<string | null>(null);
    const [selectedIds, setSelectedIds] = useState<string[]>([]);
    const [viewerImageUrl, setViewerImageUrl] = useState<string | null>(null);
    const [tradeTypeFilter, setTradeTypeFilter] = useState<'all' | 'scalp' | 'swing'>('all');
    const [outcomeFilter, setOutcomeFilter] = useState<'all' | TradeOutcome>('all');
    const [simFilter, setSimFilter] = useState<'all' | 'real' | 'simulated'>('all');

    // Bulk-void gate. Two steps — arm, then confirm — replace the old
    // one-click modal delete, and a confirmed delete is reversible for 60s.
    const [gateOpen, setGateOpen] = useState(false);
    const [gateArmed, setGateArmed] = useState(false);
    const [deleteReason, setDeleteReason] = useState('');
    const [undoBuffer, setUndoBuffer] = useState<BulkUndoBuffer | null>(null);
    const [secondsLeft, setSecondsLeft] = useState(0);
    const [undoNote, setUndoNote] = useState<string | null>(null);

    const detailTrade = trades.find(t => t.id === detailTradeId);

    useEffect(() => {
        onDocumentOpenChange?.(!!detailTradeId);
        return () => onDocumentOpenChange?.(false);
    }, [detailTradeId, onDocumentOpenChange]);

    // Wall-clock countdown. Recomputed from the deadline on every tick so a
    // throttled background tab cannot stretch the undo window, and cleared
    // from state the moment it expires so the banner disappears on its own.
    useEffect(() => {
        if (!undoBuffer) {
            setSecondsLeft(0);
            return;
        }
        const tick = () => {
            const remaining = Math.max(0, Math.ceil((undoBuffer.deadline - Date.now()) / 1000));
            setSecondsLeft(remaining);
            if (remaining <= 0) setUndoBuffer(null);
        };
        tick();
        const timer = window.setInterval(tick, 1000);
        return () => window.clearInterval(timer);
    }, [undoBuffer]);

    const filteredTrades = useMemo(() => (trades || []).filter(trade => {
        if (tradeTypeFilter !== 'all') {
            const tt = trade.tradeType || trade.analysis?.tradeType;
            if (tradeTypeFilter === 'scalp' && tt !== 'scalp') return false;
            if (tradeTypeFilter === 'swing' && tt && tt !== 'swing') return false;
        }
        if (outcomeFilter !== 'all' && trade.outcome !== outcomeFilter) return false;
        if (simFilter === 'real' && isSimulatedTrade(trade)) return false;
        if (simFilter === 'simulated' && !isSimulatedTrade(trade)) return false;
        return true;
    }), [trades, tradeTypeFilter, outcomeFilter, simFilter]);

    /** How many rows carry a scalp/swing label at all. The filter reads a field
     *  the pipeline never writes automatically, so an empty Scalp list almost
     *  always means "nothing has been classified", not "you made no scalps" —
     *  and those two need different sentences. The desk tools already follow
     *  this rule for a failed fetch: an unavailable measurement must never read
     *  as an absence of evidence. */
    const classifiedCount = useMemo(() => (trades || []).reduce(
        (n, trade) => n + ((trade.tradeType || trade.analysis?.tradeType) ? 1 : 0),
        0,
    ), [trades]);

    // The snapshot behind the gate card's summary and, on confirm, the undo
    // buffer. Reads from the live rows at open time — the gate is a review of
    // what is about to be removed, not a stale selection of ids.
    const selectedTrades = useMemo(
        () => (trades || []).filter(t => selectedIds.includes(t.id)),
        [trades, selectedIds],
    );

    const handleSelect = useCallback((id: string) => {
        setSelectedIds(prev =>
            prev.includes(id) ? prev.filter(tradeId => tradeId !== id) : [...prev, id]
        );
    }, []);

    // Stable detail-open handler for the memoized row — an inline arrow per
    // row would rebuild on every render and defeat React.memo.
    // Both callbacks sit ABOVE every conditional return: they used to live
    // below them, which crashed row-click with "Rendered fewer hooks than
    // expected" (a trade detail render has 2 fewer hooks than the list).
    const openDetailForTrade = useCallback((id: string) => setDetailTradeId(id), []);

    // Full-screen trade detail (Back button returns to the list).
    // Must sit AFTER every hook — opening a trade used to return here before
    // filter state, which crashed with "Rendered fewer hooks than expected".
    if (detailTrade) {
        return (
            <TradeDetailView
                trade={detailTrade}
                onBack={() => setDetailTradeId(null)}
                modelIdToName={modelIdToName}
                username={username}
            />
        );
    }

    const handleSelectActiveInsights = () => {
        const validIds = currentInsightIds.filter(id => trades.some(t => t.id === id));
        setSelectedIds(validIds);
    };

    const handleOpenBulkVoidGate = (): void => {
        if (selectedIds.length === 0) return;
        setUndoNote(null);
        setDeleteReason('');
        setGateArmed(false);
        setGateOpen(true);
    };

    const handleCloseBulkVoidGate = (): void => {
        setGateOpen(false);
        setGateArmed(false);
        setDeleteReason('');
    };

    // Step 2: snapshot BEFORE the delete, write the audit record, then remove
    // the rows. The chat transcript line is the durable copy of the action —
    // unlike the localStorage ring it survives a browser-data clear because
    // it lives in the session the trader actually reads.
    const handleConfirmBulkDelete = (): void => {
        if (selectedIds.length === 0) return;
        const rows = selectedTrades;
        if (rows.length === 0) return;
        const ids = rows.map(t => t.id);
        const reason = deleteReason.trim();
        setUndoBuffer({ rows, reason, deadline: Date.now() + 60_000 });

        const auditKey = `august_bulk_delete_audit_v1_${username || 'default'}`;
        try {
            const raw = localStorage.getItem(auditKey);
            const parsed: unknown = raw ? JSON.parse(raw) : [];
            const prev = Array.isArray(parsed) ? parsed : [];
            const next = [...prev, { at: new Date().toISOString(), count: rows.length, ids, reason }].slice(-50);
            localStorage.setItem(auditKey, JSON.stringify(next));
        } catch (err) {
            console.warn('[JOURNAL BULK DELETE] audit trail write failed:', err);
        }

        onDeleteTrades(ids);
        setSelectedIds([]);
        handleCloseBulkVoidGate();
        addChatSystemEntry(`[JOURNAL BULK DELETE] Removed ${rows.length} trade(s) (${rows.map(r => r.analysis?.coinName || r.id).slice(0, 4).join(', ')}): ${reason || 'no reason stated'}.`);
    };

    const handleUndoBulkDelete = (): void => {
        if (!undoBuffer) return;
        const restoredCount = undoBuffer.rows.length;
        if (onRestoreTrades) {
            onRestoreTrades(undoBuffer.rows);
            setUndoNote(null);
            // Only claim the rows came back when the bridge actually exists.
            // Without it the audit/chat note above records the void, and a
            // "Restored" line here would be a false claim in the transcript.
            addChatSystemEntry(`[JOURNAL BULK DELETE UNDONE] Restored ${restoredCount} trade(s).`);
        } else {
            // The App bridge lands in the next slice. Be explicit about the
            // degraded state rather than pretending the rows came back.
            const note = 'Restore bridge is not connected in this surface yet — the void is recorded in the audit trail and chat transcript.';
            setUndoNote(note);
            console.warn(`[JOURNAL BULK DELETE UNDONE] ${note}`);
        }
        setUndoBuffer(null);
    };

    // Route through the desk: it owns the correction/void card and its own
    // confirmation. Hand it the first selected row, or the whole id set when
    // no single row can be pinned, then step out of the way.
    const handleAskDeskVoid = (): void => {
        const first = selectedTrades[0];
        if (first) {
            askDesk('correct', { tradeId: first.id, symbol: first.analysis?.coinName, at: first.timestamp });
        } else {
            askDesk('correct', { tradeIds: selectedIds, intent: 'void-or-correct' });
        }
        handleCloseBulkVoidGate();
    };

    const handleUpdateInsights = () => {
        if (selectedIds.length > 0) {
            onUpdateInsights(selectedIds);
        }
    };

    const duplicateCount = selectedIds.filter(id => currentInsightIds.includes(id)).length;
    const newCount = selectedIds.length - duplicateCount;

    const totalTrades = filteredTrades.length;

    return (
        <div className="flex flex-col h-full bg-transparent w-full max-w-4xl mx-auto">
            {/* Filters: trade type + outcome */}
            <div className="px-8 pt-2 pb-6 shrink-0 space-y-5">
                <div className="flex items-center gap-1.5 flex-wrap">
                    {(['all', 'scalp', 'swing'] as const).map(type => (
                        <button
                            key={type}
                            onClick={() => setTradeTypeFilter(type)}
                            aria-pressed={tradeTypeFilter === type}
                            className={`px-2.5 py-1 text-ui-dense font-medium rounded-full transition-colors ${
                                tradeTypeFilter === type
                                    ? 'bg-zinc-800 text-zinc-100'
                                    : 'text-zinc-500 hover:text-zinc-200 hover:bg-surface-panel'}`}
                        >
                            {type === 'scalp' ? '◆ Scalp' : type === 'swing' ? '◇ Swing' : 'All'}
                        </button>
                    ))}
                    <span className="w-px h-4 bg-white/10 mx-0.5" />
                    {[TradeOutcome.WIN, TradeOutcome.LOSS, TradeOutcome.PENDING, TradeOutcome.ENTRY_NOT_HIT, TradeOutcome.SKIPPED].map(o => (
                        <button
                            key={o}
                            onClick={() => setOutcomeFilter(prev => prev === o ? 'all' : o)}
                            aria-pressed={outcomeFilter === o}
                            className={`px-2.5 py-1 text-ui-dense font-medium rounded-full transition-colors ${
                                outcomeFilter === o
                                    ? 'bg-zinc-800 text-zinc-100'
                                    : 'text-zinc-500 hover:text-zinc-200 hover:bg-surface-panel'
                            }`}
                        >
                            {o === TradeOutcome.WIN ? 'Win' : o === TradeOutcome.LOSS ? 'Loss' : o === TradeOutcome.PENDING ? 'Open' : o === TradeOutcome.ENTRY_NOT_HIT ? 'No Entry' : 'Skipped'}
                        </button>
                    ))}
                    {outcomeFilter !== 'all' && (
                        <button
                            onClick={() => setOutcomeFilter('all')}
                            className="p-1 text-zinc-500 hover:text-zinc-300 rounded-control hover:bg-zinc-800 transition-colors"
                            aria-label="Clear outcome filter"
                        >
                            <X className="h-3 w-3" aria-hidden="true" />
                        </button>
                    )}
                    <span className="w-px h-4 bg-white/10 mx-0.5" />
                    {(['all', 'real', 'simulated'] as const).map(mode => (
                        <button
                            key={mode}
                            type="button"
                            data-testid={`trade-log-sim-filter-${mode}`}
                            onClick={() => setSimFilter(mode)}
                            aria-pressed={simFilter === mode}
                            className={`px-2.5 py-1 text-ui-dense font-medium rounded-full transition-colors ${
                                simFilter === mode
                                    ? 'bg-zinc-800 text-zinc-100'
                                    : 'text-zinc-500 hover:text-zinc-200 hover:bg-surface-panel'
                            }`}
                        >
                            {mode === 'real' ? 'Live' : mode === 'simulated' ? 'Paper' : 'All Sources'}
                        </button>
                    ))}
                </div>
            </div>

            {/* A confirmed bulk void is reversible for 60 seconds. The banner
                sits above the list so it cannot be scrolled out of reach. */}
            {undoBuffer && (
                <div data-testid="bulk-delete-undo-banner" className="mx-8 mb-3 shrink-0 rounded-control border border-hairline bg-zinc-800 px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap">
                    <div className="min-w-0">
                        <p className="text-ui-sm text-zinc-100 font-medium">
                            Deleted {undoBuffer.rows.length} trade(s) · Undo available for {secondsLeft}s
                        </p>
                        {undoBuffer.reason && (
                            <p className="mt-0.5 text-ui-2xs text-zinc-500 truncate" title={undoBuffer.reason}>
                                Reason: {undoBuffer.reason}
                            </p>
                        )}
                    </div>
                    <button
                        type="button"
                        data-testid="bulk-delete-undo-btn"
                        onClick={handleUndoBulkDelete}
                        className="rounded-control border border-hairline bg-surface-panel px-3 py-1.5 text-ui-dense font-medium text-zinc-100 transition-colors hover:bg-zinc-700 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                    >
                        Undo ({secondsLeft}s)
                    </button>
                </div>
            )}

            {undoNote && (
                <div data-testid="bulk-delete-undo-note" className="mx-8 mb-3 shrink-0 rounded-control border border-hairline bg-surface-panel px-4 py-2.5 flex items-start justify-between gap-3">
                    <p className="text-ui-dense text-zinc-400">{undoNote}</p>
                    <button
                        type="button"
                        onClick={() => setUndoNote(null)}
                        aria-label="Dismiss restore note"
                        className="shrink-0 p-0.5 text-zinc-500 hover:text-zinc-200 rounded-control hover:bg-zinc-800 transition-colors"
                    >
                        <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                </div>
            )}

            {currentInsightIds.length > 0 && (
                <div className="px-8 pb-4 shrink-0">
                    <button onClick={handleSelectActiveInsights} className="text-ui-sm text-zinc-400 hover:text-zinc-200 transition-colors">
                        Select {currentInsightIds.length} memory trades
                    </button>
                </div>
            )}

            {/* Selected Actions */}
            {selectedIds.length > 0 && (
                <div className="p-4 border-b border-zinc-800 bg-surface-panel/50 shrink-0 animate-fade-in">
                    <div className="flex flex-col gap-2">
                        <button
                            onClick={handleUpdateInsights}
                            disabled={isSummarizing || newCount === 0}
                            className={`w-full flex items-center justify-center gap-2 font-semibold py-3 px-4 rounded-control transition-colors duration-[150ms] ease-[var(--ease-snappy)] uppercase text-ui-sm tracking-widest disabled:opacity-50 disabled:cursor-not-allowed ${duplicateCount > 0 && newCount === 0
                                ? 'bg-zinc-800 border border-zinc-700 text-zinc-500'
                                : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-100 border border-zinc-600'
                                }`}
                        >
                            {isSummarizing ? <LoadingIcon className="w-4 h-4" aria-hidden="true" /> : <StarIcon className="w-4 h-4" aria-hidden="true" />}
                            {isSummarizing ? 'Synthesizing...' :
                                duplicateCount > 0
                                    ? `Add ${newCount} New (${duplicateCount} Duplicates)`
                                    : `Set as Recent Insights (${selectedIds.length})`
                            }
                        </button>
                        {duplicateCount > 0 && (
                            <div className="text-ui-xs text-center text-zinc-300 uppercase font-bold tracking-wider animate-pulse">
                                {duplicateCount === selectedIds.length
                                    ? 'All selected trades are already in Recent Insights'
                                    : `${duplicateCount} duplicate(s) will be skipped`
                                }
                            </div>
                        )}
                        <button
                            type="button"
                            data-testid="bulk-delete-open"
                            onClick={handleOpenBulkVoidGate}
                            disabled={isSummarizing}
                            aria-expanded={gateOpen}
                            className="w-full flex items-center justify-center gap-2 border border-hairline bg-zinc-800 hover:bg-zinc-700 text-zinc-100 font-semibold py-3 px-4 rounded-control transition-colors duration-[150ms] ease-[var(--ease-snappy)] uppercase text-ui-sm tracking-widest disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                        >
                            <TrashIcon /> Delete Selected ({selectedIds.length})
                        </button>
                    </div>
                </div>
            )}

            {/* Inline two-step gate. No modal, no one-click wipe: the trader
                sees exactly which rows are about to go and why before the
                confirm arm enables. */}
            {selectedIds.length > 0 && gateOpen && (
                <div data-testid="bulk-delete-gate-card" className="p-4 border-b border-hairline bg-surface-panel shrink-0 animate-fade-in">
                    <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                            <h3 className="text-ui-sm font-semibold uppercase tracking-wider text-zinc-300">Bulk void — review before deleting</h3>
                            <p className="mt-1 text-ui-dense text-zinc-500">
                                {selectedIds.length} selected trade(s) will be removed from the journal. A 60-second undo window opens after confirmation.
                            </p>
                        </div>
                        <button
                            type="button"
                            onClick={handleCloseBulkVoidGate}
                            aria-label="Close bulk void gate"
                            className="shrink-0 p-1 text-zinc-500 hover:text-zinc-200 rounded-control hover:bg-zinc-800 transition-colors"
                        >
                            <X className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                    </div>
                    <ul className="mt-2 space-y-0.5 max-h-24 overflow-y-auto custom-scrollbar">
                        {selectedTrades.slice(0, 8).map(t => (
                            <li key={t.id} className="text-ui-xs text-zinc-400 tabular-nums">
                                <span className="text-zinc-200">{t.analysis?.coinName || t.id}</span>
                                {' · '}{t.analysis?.direction || 'Neutral'}
                                {' · '}{t.outcome}
                            </li>
                        ))}
                        {selectedTrades.length > 8 && (
                            <li className="text-ui-2xs text-zinc-600">+ {selectedTrades.length - 8} more…</li>
                        )}
                    </ul>
                    <input
                        type="text"
                        data-testid="bulk-delete-reason"
                        value={deleteReason}
                        onChange={e => setDeleteReason(e.target.value)}
                        placeholder="Reason for bulk void (recorded in audit trail)"
                        aria-label="Reason for bulk void"
                        className="mt-3 w-full rounded-control border border-hairline bg-surface-page px-3 py-2 text-ui-sm text-zinc-100 placeholder:text-zinc-600 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                    />
                    <div className="mt-3 flex items-center gap-2 flex-wrap">
                        {!gateArmed ? (
                            <button
                                type="button"
                                data-testid="bulk-delete-arm"
                                onClick={() => setGateArmed(true)}
                                className="rounded-control border border-hairline bg-zinc-800 px-3 py-1.5 text-ui-dense font-medium text-zinc-100 transition-colors hover:bg-zinc-700 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                            >
                                Arm bulk delete
                            </button>
                        ) : (
                            <>
                                <button
                                    type="button"
                                    data-testid="bulk-delete-confirm"
                                    onClick={handleConfirmBulkDelete}
                                    className="rounded-control border border-hairline bg-zinc-800 px-3 py-1.5 text-ui-dense font-medium text-zinc-100 transition-colors hover:bg-zinc-700 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                                >
                                    Confirm delete ({selectedIds.length})
                                </button>
                                <button
                                    type="button"
                                    data-testid="bulk-delete-cancel"
                                    onClick={handleCloseBulkVoidGate}
                                    className="rounded-control border border-hairline px-3 py-1.5 text-ui-dense font-medium text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                                >
                                    Cancel
                                </button>
                            </>
                        )}
                        <button
                            type="button"
                            data-testid="bulk-delete-ask-desk"
                            onClick={handleAskDeskVoid}
                            className="rounded-control border border-hairline px-3 py-1.5 text-ui-dense font-medium text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                        >
                            Void in chat
                        </button>
                    </div>
                </div>
            )}

            {/* Trade List - Virtualized */}
            <div className="flex-1 overflow-hidden px-8 pb-8">
                {totalTrades === 0 && trades.length === 0 ? (
                    <div className="h-full rounded-bubble border border-zinc-800 bg-surface-panel overflow-hidden flex flex-col">
                        <EmptyState
                            icon={<Bookmark className="w-8 h-8" aria-hidden="true" />}
                            title="No trades logged yet"
                            description="Ask August for a setup and track the plan, or bring in the fills you already traded."
                            action={
                                <button
                                    type="button"
                                    data-testid="journal-empty-ask"
                                    onClick={() => askDeskDraft('Find me a clean setup on BTC with entry, stop and target.')}
                                    className="inline-flex h-8 items-center rounded-control bg-zinc-100 px-3 text-ui-sm font-medium text-zinc-950 transition-colors hover:bg-white"
                                >
                                    Ask August for a setup
                                </button>
                            }
                            secondaryAction={
                                <button
                                    type="button"
                                    data-testid="journal-empty-import"
                                    onClick={() => openSettingsSection('actions')}
                                    className="inline-flex h-8 items-center rounded-control border border-hairline px-3 text-ui-sm text-zinc-300 transition-colors hover:bg-zinc-800"
                                >
                                    Import exchange fills CSV
                                </button>
                            }
                            className="flex-1"
                        />
                    </div>
                ) : totalTrades === 0 && tradeTypeFilter !== 'all' && classifiedCount === 0 ? (
                    <EmptyState
                        icon={<Bookmark className="w-8 h-8" aria-hidden="true" />}
                        title="Nothing is classified yet"
                        description={`None of the ${trades.length} logged ${trades.length === 1 ? 'trade has' : 'trades have'} a scalp/swing label. Verdicts are classified when they finalize, so these predate that — an empty list here says nothing about how you traded.`}
                        action={
                            <button
                                type="button"
                                data-testid="journal-clear-type-filter"
                                onClick={() => setTradeTypeFilter('all')}
                                className="px-3 py-1.5 text-ui-sm font-medium rounded-full bg-zinc-800 text-zinc-100 hover:bg-zinc-700 transition-colors"
                            >
                                Show all trades
                            </button>
                        }
                        className="h-full"
                    />
                ) : totalTrades === 0 ? (
                    <EmptyState
                        icon={<Bookmark className="w-8 h-8" aria-hidden="true" />}
                        title="No matching trades"
                        description="Nothing matches the current filters."
                        action={
                            <Button
                                size="md"
                                data-testid="journal-clear-filters"
                                onClick={() => { setTradeTypeFilter('all'); setOutcomeFilter('all'); setSimFilter('all'); }}
                            >
                                Clear filters
                            </Button>
                        }
                        className="h-full"
                    />
                ) : (
                    <div className="h-full rounded-bubble border border-zinc-800 bg-surface-panel overflow-hidden flex flex-col">
                        <Virtuoso
                            style={{ height: '100%' }}
                            data={filteredTrades}
                            itemContent={(_index, trade) => (
                                <div className="border-b border-zinc-800 last:border-b-0">
                                    <TradeLogRow
                                        trade={trade}
                                        onOpenDetail={openDetailForTrade}
                                        isSelected={selectedIds.includes(trade.id)}
                                        onSelect={handleSelect}
                                        isInsight={currentInsightIds.includes(trade.id)}
                                    />
                                </div>
                            )}
                        />
                    </div>
                )}
            </div>

            {/* Image Viewer Modal */}
            <ImageViewerModal
                imageUrl={viewerImageUrl}
                onClose={() => setViewerImageUrl(null)}
            />
        </div>
    );
};

export default React.memo(TradeLogContent);
