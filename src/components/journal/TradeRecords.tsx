/**
 * TradeRecords — the Trade Log's Records tab: one full record per trade, with
 * the score of each strategy above them and both files to take them out as.
 *
 * History lists what the ledger settled, one row per exit. This lists trades: a
 * trade that sold at two targets is one record with one result.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { useTradeRecords, type TradeRecordsView } from '../../hooks/useTradeRecords';
import { MIN_TRADES_TO_JUDGE, NOT_RECORDED, strategyScores, type TradeRecord } from '../../services/journal/tradeRecords';
import { analyzeTradeOutcomePatterns } from '../../services/paper/paperIndicatorAttribution';
import { signedPct, signedR, signedUsd } from '../../services/paper/paperReadout';
import type { LoggedTrade } from '../../types/trade';
import type { UnifiedTrainingRecord } from '../../types/training';
import { fmtChartPrice } from '../../utils/axisPriceFormat';
import { outcomeChip, outcomeText } from '../../utils/outcomeTone';
import { display } from '../../utils/symbol';
import { phtStamp } from '../../utils/timezone';
import {
    exportTradeRecordsCsv, exportTradeRecordsMarkdown, heldFor, priceOr, resultLabel, sideLabel, usdOr,
} from '../../utils/tradeRecordExport';
import Disclosure from '../shared/Disclosure';
import { FileSpreadsheet, FileText } from '../shared/Icons';
import { Button } from '../ui/Button';
import { SectionLabel } from '../ui/SectionLabel';
import { TradeIndicatorComparison } from './TradeIndicatorComparison';
import {
    AftermathSection,
    buildArchiveOverlayMap,
    TradeRecordsCorpusBar,
    type ArchiveOverlay,
} from './TradeRecordsCorpusBar';
import { PatternEdgeCard } from './PatternEdgeCard';

const TrainingDatasetModal = React.lazy(() => import('./TrainingDatasetModal'));

type Filter = 'all' | TradeRecord['result'];
const FILTERS: ReadonlyArray<{ id: Filter; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'win', label: 'Wins' },
    { id: 'loss', label: 'Losses' },
    { id: 'even', label: 'Break-even' },
    { id: 'open', label: 'Still open' },
];

/** A partly closed trade is in two lists: its result so far, and still open. */
const matches = (r: TradeRecord, filter: Filter): boolean =>
    filter === 'open' ? r.stillOpen : filter === 'all' || r.result === filter;

const Chip: React.FC<{ record: TradeRecord }> = ({ record }) => (
    <span className={`shrink-0 rounded-badge px-1.5 py-0.5 text-ui-2xs font-semibold ${outcomeChip(record.result === 'open' ? 'even' : record.result)}`}>
        {resultLabel(record)}
    </span>
);

const Fact: React.FC<{ label: string; value: string; className?: string; postHoc?: boolean }> = ({
    label, value, className = 'text-zinc-300', postHoc = false,
}) => (
    <div className="min-w-0">
        <SectionLabel as="dt">{label}{postHoc ? ' (added after close)' : ''}</SectionLabel>
        <dd className={`mt-0.5 break-words font-figure text-ui-dense ${value === NOT_RECORDED ? 'text-zinc-500' : className}`}>{value}</dd>
    </div>
);

const Words: React.FC<{ title: string; text: string | null; postHoc?: boolean }> = ({ title, text, postHoc = false }) => (
    <section>
        <SectionLabel as="h4">{title}{postHoc ? ' (added after close)' : ''}</SectionLabel>
        <p className={`mt-1 max-w-[75ch] whitespace-pre-wrap text-ui-sm leading-relaxed ${text ? 'text-zinc-300' : 'text-zinc-500'}`}>{text ?? NOT_RECORDED}</p>
    </section>
);

const INPUT = 'w-full rounded-control border border-hairline bg-surface-page px-2.5 py-1.5 text-ui-sm text-zinc-200 placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500';

/**
 * The words a trader can add: the lesson any time, the strategy only while it
 * is blank. Draft state is preserved across background record refreshes (keyed
 * by `record.id`, syncing external lesson changes only when the form is clean).
 */
const WriteLesson: React.FC<{ record: TradeRecord; write: TradeRecordsView['write'] }> = ({ record, write }) => {
    const [strategy, setStrategy] = useState('');
    const [lesson, setLesson] = useState(record.lesson ?? '');
    const [lessonDirty, setLessonDirty] = useState(false);
    const [note, setNote] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!lessonDirty) setLesson(record.lesson ?? '');
    }, [record.lesson, lessonDirty]);

    const canAddStrategy = record.strategy === null;
    const changed = (canAddStrategy && strategy.trim() !== '') || (lesson.trim() !== '' && lesson.trim() !== (record.lesson ?? ''));
    const save = async (): Promise<void> => {
        setSaving(true);
        setNote(null);
        const error = await write(record, {
            ...(canAddStrategy && strategy.trim() ? { strategy: strategy.trim() } : {}),
            ...(lesson.trim() && lesson.trim() !== (record.lesson ?? '') ? { lesson: lesson.trim() } : {}),
        }).catch(() => 'It was not saved. Try again.');
        setSaving(false);
        setNote(error ?? 'Saved');
        if (!error) {
            setStrategy('');
            setLessonDirty(false);
        }
    };
    return (
        <form className="max-w-[75ch] space-y-2" onSubmit={e => { e.preventDefault(); void save(); }}>
            {record.strategy === null && (
                <div>
                    <SectionLabel as="label" htmlFor={`strategy-${record.id}`}>Add the strategy</SectionLabel>
                    <input
                        id={`strategy-${record.id}`}
                        value={strategy}
                        onChange={e => setStrategy(e.target.value)}
                        placeholder="Name the setup, e.g. Trendline retest"
                        className={`mt-1 ${INPUT}`}
                    />
                </div>
            )}
            <div>
                <SectionLabel as="label" htmlFor={`lesson-${record.id}`}>{record.lesson ? 'Lesson' : 'Add the lesson'}</SectionLabel>
                <textarea
                    id={`lesson-${record.id}`}
                    rows={2}
                    value={lesson}
                    onChange={e => { setLesson(e.target.value); setLessonDirty(true); }}
                    placeholder="What did this trade teach you?"
                    className={`mt-1 resize-y ${INPUT}`}
                />
            </div>
            <div className="flex items-center gap-3">
                <Button type="submit" disabled={!changed || saving} data-testid="trade-record-save">{saving ? 'Saving' : 'Save'}</Button>
                {note && <span role="status" className="text-ui-xs text-zinc-400">{note}</span>}
            </div>
        </form>
    );
};

const Details: React.FC<{ record: TradeRecord; write: TradeRecordsView['write']; overlay?: ArchiveOverlay }> = ({ record: r, write, overlay }) => {
    const entrySnap = r.indicatorsAtEntry ?? overlay?.indicatorsAtEntry ?? null;
    const exitSnap = r.indicatorsAtExit ?? overlay?.indicatorsAtExit ?? null;
    const effectiveAttribution = useMemo(() => {
        if (r.attribution && (r.indicatorsAtEntry || !overlay?.indicatorsAtEntry) && (r.indicatorsAtExit || !overlay?.indicatorsAtExit)) {
            return r.attribution;
        }
        return analyzeTradeOutcomePatterns({
            side: r.side,
            outcome: r.stillOpen ? 'open' : r.result,
            grossPnlUsd: r.grossUsd,
            netPnlUsd: r.netUsd,
            closeReason: r.closeReason,
            mfeR: r.movePartial ? null : r.bestR,
            maeR: r.movePartial ? null : r.worstR,
            entryIndicators: entrySnap ?? undefined,
            exitIndicators: exitSnap ?? undefined,
        }) ?? r.attribution;
    }, [r, entrySnap, exitSnap, overlay]);
    return (
    <div className="space-y-5 border-t border-hairline px-4 py-4" data-testid="trade-record-details">
        <Words title={r.stillOpen ? 'So far' : 'How it ended'} text={r.story} />
        <Words title="Why this trade" text={r.why} postHoc={r.postHocFields.includes('thesis')} />
        <Words title="Evidence" text={r.evidence} postHoc={r.postHocFields.includes('evidence')} />
        <Words title="Cancel if" text={r.cancelIf} postHoc={r.postHocFields.includes('cancelIf')} />
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
            {r.profileUsername && <Fact label="Profile" value={r.profileUsername} />}
            <Fact label="Strategy" value={r.strategy ?? NOT_RECORDED} postHoc={r.postHocFields.includes('strategy')} />
            <Fact label="Timeframe" value={r.timeframe ?? NOT_RECORDED} postHoc={r.postHocFields.includes('timeframe')} />
            <Fact label="Opened by" value={r.openedBy ?? NOT_RECORDED} />
            <Fact label="Order" value={r.orderType === null ? NOT_RECORDED : r.orderType === 'limit' ? 'Limit' : 'Market'} />
            <Fact label="Opened" value={phtStamp(r.openedAt)} />
            <Fact label="Closed" value={r.closedAt === null ? 'Still open' : phtStamp(r.closedAt)} />
            <Fact label="Held for" value={heldFor(r)} />
            <Fact label="Size" value={r.qty === null ? NOT_RECORDED : `${Number(r.qty.toFixed(6))}${r.leverage ? ` at ${r.leverage}x` : ''}`} />
            <Fact label="Entry" value={priceOr(r.entry)} />
            <Fact label="Stop" value={priceOr(r.stop)} />
            <Fact label="Targets" value={r.targets.map(fmtChartPrice).join(' / ') || NOT_RECORDED} />
            <Fact label="Average exit" value={r.exit === null && r.result === 'open' ? '—' : priceOr(r.exit)} />
            <Fact label="Money at risk" value={r.riskUsd === null ? NOT_RECORDED : `$${r.riskUsd.toFixed(2)}`} />
            <Fact label="Before costs" value={r.exits.length === 0 && r.result === 'open' ? '—' : usdOr(r.grossUsd)} />
            <Fact label="Fees" value={r.feesUsd === null ? NOT_RECORDED : `$${r.feesUsd.toFixed(2)}`} />
            <Fact label="Funding" value={r.fundingUsd === null ? NOT_RECORDED : signedUsd(-r.fundingUsd)} />
            <Fact label="Return on margin" value={signedPct(r.returnOnMarginPct)} />
            <Fact label="Best point" value={r.bestR === null ? NOT_RECORDED : `${signedR(r.bestR)}${r.movePartial ? ' (bars)' : ''}`} />
            <Fact label="Worst point" value={r.worstR === null ? NOT_RECORDED : `${signedR(-r.worstR)}${r.movePartial ? ' (bars)' : ''}`} />
        </dl>
        {r.changes.length > 0 && (
            <section>
                <SectionLabel as="h4">Plan changes</SectionLabel>
                <ul className="mt-1 space-y-1 font-figure text-ui-dense text-zinc-300">
                    {r.changes.map((c, idx) => (
                        <li key={`${c.at}-${idx}`}>
                            {phtStamp(c.at)} · stop {fmtChartPrice(c.stopLoss)} · targets {c.takeProfits.map(fmtChartPrice).join(' / ') || '—'}
                        </li>
                    ))}
                </ul>
            </section>
        )}
        {r.exits.length > 0 && (
            <section>
                <SectionLabel as="h4">Exits</SectionLabel>
                <ul className="mt-1 space-y-1 font-figure text-ui-dense text-zinc-300">
                    {r.exits.map((e, i) => (
                        <li key={`${e.at}-${i}`}>
                            {phtStamp(e.at)} · {e.reason} at {fmtChartPrice(e.price)} · {Number(e.qty.toFixed(6))} · <span className={outcomeText(e.netUsd > 0 ? 'win' : e.netUsd < 0 ? 'loss' : 'even')}>{signedUsd(e.netUsd)}</span>
                        </li>
                    ))}
                </ul>
            </section>
        )}
        {/* A real trade's lesson is its post-mortem, which History edits. */}
        <TradeIndicatorComparison
            entry={entrySnap}
            exit={exitSnap}
            attribution={effectiveAttribution}
            compact
        />
        {overlay?.aftermath && <AftermathSection aftermath={overlay.aftermath} />}
        {r.editable ? <WriteLesson key={r.id} record={r} write={write} /> : <Words title="Lesson" text={r.lesson} />}
    </div>
    );
};

const RecordRow: React.FC<{ record: TradeRecord; write: TradeRecordsView['write']; overlay?: ArchiveOverlay }> = ({ record: r, write, overlay }) => {
    const [open, setOpen] = useState(false);
    return (
        <Disclosure
            testId="trade-record"
            className="border-b border-hairline last:border-b-0"
            summaryClassName="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 transition-colors hover:bg-white/[0.03] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-zinc-500"
            open={open}
            onToggle={setOpen}
            summary={(
                <>
                    <span className="w-8 shrink-0 font-figure text-ui-xs text-zinc-500">#{r.number}</span>
                    {r.profileUsername && (
                        <span
                            data-testid="trade-record-profile-badge"
                            className="shrink-0 rounded-control border border-hairline bg-surface-page px-1.5 py-0.5 text-ui-2xs font-medium text-zinc-300"
                        >
                            {r.profileUsername}
                        </span>
                    )}
                    <Chip record={r} />
                    <span className="text-ui-sm font-medium text-zinc-100">{display(r.coin)}</span>
                    <span className="text-ui-xs text-zinc-400">{sideLabel(r)}{r.kind === 'real' ? ' · Real' : ''}</span>
                    <span className={`min-w-0 truncate text-ui-xs ${r.strategy ? 'text-zinc-300' : 'text-zinc-500'}`}>
                        {r.strategy
                            ? `${r.strategy}${r.postHocFields.includes('strategy') ? ' (added after close)' : ''}`
                            : 'Strategy not recorded'}
                    </span>
                    <span className="text-ui-xs text-zinc-500">{phtStamp(r.closedAt ?? r.openedAt)}</span>
                    <span className={`ml-auto font-figure text-ui-sm font-semibold ${outcomeText(r.netUsd === null ? undefined : r.netUsd > 0 ? 'win' : r.netUsd < 0 ? 'loss' : 'even')}`}>
                        {r.netUsd === null ? '—' : `${signedUsd(r.netUsd)}${r.netR === null ? '' : ` · ${signedR(r.netR)}`}`}{r.stillOpen && r.netUsd !== null ? ' so far' : ''}
                    </span>
                </>
            )}
        >
            {open && <Details record={r} write={write} overlay={overlay} />}
        </Disclosure>
    );
};

const TradeRecords: React.FC<{
    username: string;
    trades: readonly LoggedTrade[];
    externalRecords?: TradeRecord[];
    externalLoading?: boolean;
    externalWrite?: TradeRecordsView['write'];
}> = ({ username, trades, externalRecords, externalLoading, externalWrite }) => {
    const own = useTradeRecords(username, externalRecords ? [] : trades, !externalRecords);
    const records = externalRecords ?? own.records;
    const loading = externalRecords ? Boolean(externalLoading) : own.loading;
    const write = externalWrite ?? own.write;
    const [filter, setFilter] = useState<Filter>('all');
    const [overlays, setOverlays] = useState<Map<string, ArchiveOverlay>>(() => new Map());
    const [archivedCorpus, setArchivedCorpus] = useState<UnifiedTrainingRecord[]>([]);
    const [auditorOpen, setAuditorOpen] = useState(false);
    const [corpusStatus, setCorpusStatus] = useState<string | null>(null);
    const scores = useMemo(() => strategyScores(records), [records]);
    const shown = filter === 'all' ? records : records.filter(r => matches(r, filter));
    const countOf = (id: Filter): number => (id === 'all' ? records.length : records.filter(r => matches(r, id)).length);
    const recordsSig = useMemo(() => records.map(r => `${r.id}:${r.result}:${r.closedAt ?? ''}`).join('|'), [records]);

    useEffect(() => {
        setOverlays(new Map());
        setArchivedCorpus([]);
    }, [username]);

    useEffect(() => {
        let alive = true;
        void import('../../services/learning/trainingData/trainingArchive')
            .then(m => m.readTrainingArchive(username))
            .then(archived => {
                if (alive) {
                    setOverlays(buildArchiveOverlayMap(archived));
                    setArchivedCorpus(archived);
                }
            })
            .catch(() => {});
        return () => { alive = false; };
    }, [username, recordsSig]);

    return (
        <div className="h-full overflow-y-auto custom-scrollbar" data-testid="trade-records">
            <div className="space-y-6 px-5 py-6 sm:px-8">
                <div className="flex flex-wrap items-center gap-2">
                    <div role="group" aria-label="Show trades" className="flex flex-wrap items-center gap-1">
                        {FILTERS.map(f => (
                            <button
                                key={f.id}
                                type="button"
                                aria-pressed={filter === f.id}
                                onClick={() => setFilter(f.id)}
                                className={`h-7 rounded-control px-2.5 text-ui-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500 ${filter === f.id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}
                            >
                                {f.label} ({countOf(f.id)})
                            </button>
                        ))}
                    </div>
                    <div className="ml-auto flex flex-wrap items-center gap-2">
                        <TradeRecordsCorpusBar
                            username={username}
                            trades={trades}
                            onOverlaysUpdated={(map, archived) => {
                                setOverlays(map);
                                setArchivedCorpus(archived);
                            }}
                            onOpenAuditor={() => setAuditorOpen(true)}
                            status={corpusStatus}
                            onStatus={setCorpusStatus}
                        />
                        <Button data-testid="trade-records-csv" disabled={records.length === 0} title="One row per trade, for a spreadsheet" onClick={() => exportTradeRecordsCsv(records)}>
                            <FileSpreadsheet className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />Export CSV
                        </Button>
                        <Button data-testid="trade-records-md" disabled={records.length === 0} title="One section per trade, to read" onClick={() => exportTradeRecordsMarkdown(records)}>
                            <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />Export MD
                        </Button>
                    </div>
                </div>
                {corpusStatus && (
                    <p role="status" data-testid="trade-records-corpus-status" className="text-ui-xs text-zinc-400">
                        {corpusStatus}
                    </p>
                )}
                {archivedCorpus.length > 0 && <PatternEdgeCard records={archivedCorpus} />}
                {scores.length > 0 && (
                    <section data-testid="trade-records-strategies">
                        <SectionLabel as="h3">By strategy</SectionLabel>
                        <ul className="mt-2 rounded-card border border-hairline">
                            {scores.map(s => (
                                <li key={s.strategy} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-hairline px-4 py-2 text-ui-xs last:border-b-0">
                                    <span className="min-w-0 truncate text-zinc-200">{s.strategy}</span>
                                    <span className="font-figure text-zinc-400">
                                        {s.wins} won · {s.losses} lost{s.evens > 0 ? ` · ${s.evens} even` : ''}
                                    </span>
                                    {s.trades < MIN_TRADES_TO_JUDGE && <span className="text-zinc-500">Too few trades to judge</span>}
                                    <span className={`ml-auto font-figure ${outcomeText(s.netUsd > 0 ? 'win' : s.netUsd < 0 ? 'loss' : 'even')}`}>
                                        {signedUsd(s.netUsd)}{s.averageR === null ? '' : ` · ${signedR(s.averageR)} average`}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    </section>
                )}
                {shown.length === 0 ? (
                    <p className="py-8 text-ui-sm text-zinc-500" data-testid="trade-records-empty">
                        {loading ? 'Loading your trades' : records.length === 0 ? 'No trades yet. Every trade you or August makes gets its record here.' : 'No trades like this yet.'}
                    </p>
                ) : (
                    <div className="rounded-card border border-hairline">
                        {shown.map(r => (
                            <RecordRow
                                key={`${r.profileUsername ?? username}:${r.kind}:${r.id}`}
                                record={r}
                                write={write}
                                overlay={!r.profileUsername || r.profileUsername === username ? overlays.get(`${r.kind}:${r.id}`) : undefined}
                            />
                        ))}
                    </div>
                )}
            </div>
            {auditorOpen && (
                <React.Suspense fallback={null}>
                    <TrainingDatasetModal
                        username={username}
                        trades={trades}
                        onClose={() => setAuditorOpen(false)}
                    />
                </React.Suspense>
            )}
        </div>
    );
};

export default TradeRecords;
