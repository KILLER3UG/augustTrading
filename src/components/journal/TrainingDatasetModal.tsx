/**
 * TrainingDatasetModal — lazy-loaded Dataset Quality Auditor modal (mounted via
 * portal outside `<main>` so overlays satisfy the render-probe invariant).
 *
 * Shows taken vs declined-pass counts, class balance, per-feature completeness %,
 * strict chronological 70/15/15 train/val/test split boundaries, and one-click
 * export of Corpus JSONL, Tabular CSV, and SFT JSONL.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { LoggedTrade } from '../../types/trade';
import type { UnifiedTrainingRecord } from '../../types/training';
import { auditTrainingDataset } from '../../services/journal/patternEdgeAnalytics';
import { useEscapeClose } from '../../hooks/useEscapeClose';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { Button } from '../ui/Button';
import { SectionLabel } from '../ui/SectionLabel';

interface Props {
    username: string;
    trades: readonly LoggedTrade[];
    onClose: () => void;
}

const fmtDate = (ms: number | null): string => (ms ? new Date(ms).toISOString().slice(0, 10) : '—');

const TrainingDatasetModal: React.FC<Props> = ({ username, trades, onClose }) => {
    const [records, setRecords] = useState<UnifiedTrainingRecord[]>([]);
    const [loading, setLoading] = useState(true);
    const [includeReplay, setIncludeReplay] = useState(true);
    const [busyExport, setBusyExport] = useState(false);
    const [note, setNote] = useState<string | null>(null);
    const dialogRef = useFocusTrap<HTMLDivElement>(true);
    const genRef = useRef(0);
    const tradesRef = useRef(trades);
    tradesRef.current = trades;
    const tradesSig = useMemo(
        () => trades.map(t => `${t.id}:${t.outcome}:${t.outcomeResolvedAt ?? ''}`).join('|'),
        [trades],
    );

    useEscapeClose(true, onClose);

    useEffect(() => {
        genRef.current += 1;
        setRecords([]);
        setNote(null);
    }, [username]);

    useEffect(() => {
        const myGen = ++genRef.current;
        setLoading(true);
        void import('../../services/learning/trainingData/trainingArchive')
            .then(m => m.syncTrainingArchive({ user: username, trades: tradesRef.current }))
            .then(all => {
                if (genRef.current === myGen) {
                    setRecords(all);
                    setLoading(false);
                }
            })
            .catch(() => {
                if (genRef.current === myGen) {
                    setRecords([]);
                    setLoading(false);
                }
            });
        return () => { genRef.current += 1; };
    }, [username, tradesSig]);

    const audit = useMemo(
        () => auditTrainingDataset(records, { includeReplayPractice: includeReplay }),
        [records, includeReplay],
    );

    const handleExport = async (format: 'corpus' | 'tabular' | 'sft'): Promise<void> => {
        if (busyExport || records.length === 0) return;
        const myGen = genRef.current;
        const snapshot = records;
        setBusyExport(true);
        setNote(null);
        try {
            const [fmt, exp] = await Promise.all([
                import('../../utils/trainingCorpusExport'),
                import('../../services/infrastructure/ExportService'),
            ]);
            if (genRef.current !== myGen) return;
            const stamp = new Date().toISOString().slice(0, 10);
            const opts = { includeReplayPractice: includeReplay };
            const content = format === 'corpus'
                ? fmt.formatTrainingCorpusJsonl(snapshot, opts)
                : format === 'tabular'
                    ? fmt.formatTrainingTabularCsv(snapshot, opts)
                    : fmt.formatTrainingSftJsonl(snapshot, opts);
            const filename = format === 'corpus'
                ? `training-corpus-${stamp}.jsonl`
                : format === 'tabular'
                    ? `training-tabular-${stamp}.csv`
                    : `training-sft-${stamp}.jsonl`;
            const count = format === 'tabular'
                ? Math.max(0, content.split('\n').filter(Boolean).length - 1)
                : content.split('\n').filter(Boolean).length;
            if (count === 0) {
                setNote('No matching records available for this export format yet.');
                return;
            }
            const res = await exp.exportTextAsFile(content, filename);
            if (genRef.current !== myGen) return;
            setNote(res.success ? `Exported ${count} records to ${filename}.` : (res.error ?? 'Export failed.'));
        } catch (err) {
            if (genRef.current === myGen) setNote(err instanceof Error ? err.message : 'Export failed.');
        } finally {
            if (genRef.current === myGen) setBusyExport(false);
        }
    };

    const modal = (
        <div
            role="dialog"
            aria-modal="true"
            aria-label="Training dataset quality auditor"
            data-testid="training-dataset-modal"
            className="fixed inset-0 z-confirm flex items-center justify-center bg-black/75 p-4"
            onClick={e => { if (e.target === e.currentTarget) onClose(); }}
        >
            <div ref={dialogRef} tabIndex={-1} className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-card border border-hairline bg-surface-panel p-5 shadow-elevated focus:outline-none custom-scrollbar">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline pb-3">
                    <div>
                        <h3 className="text-ui-base font-semibold text-zinc-100">Training dataset quality auditor</h3>
                        <p className="mt-0.5 text-ui-xs text-zinc-400">{loading ? 'Syncing unified archive…' : audit.readinessNote}</p>
                    </div>
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            aria-pressed={includeReplay}
                            onClick={() => setIncludeReplay(v => !v)}
                            className={`h-7 rounded-control border border-hairline px-2 text-ui-xs ${includeReplay ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}
                        >
                            Replay: {includeReplay ? 'On' : 'Off'}
                        </button>
                        <Button onClick={onClose}>Close</Button>
                    </div>
                </div>

                <div className="mt-4 space-y-4">
                    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                        <div className="rounded-control border border-hairline bg-surface-page p-2.5">
                            <SectionLabel as="dt">Total corpus</SectionLabel>
                            <dd className="mt-1 font-figure text-ui-base font-semibold text-zinc-100">{audit.totalRecords}</dd>
                            <span className="text-ui-2xs text-zinc-500">{audit.takenCount} taken · {audit.declinedPassCount} passes</span>
                        </div>
                        <div className="rounded-control border border-hairline bg-surface-page p-2.5">
                            <SectionLabel as="dt">By source</SectionLabel>
                            <dd className="mt-1 font-figure text-ui-xs text-zinc-200">
                                {audit.signalCount} sig · {audit.paperCount} paper · {audit.realCount} real
                            </dd>
                            <span className="text-ui-2xs text-zinc-500">{audit.replayPracticeCount} replay drills</span>
                        </div>
                        <div className="rounded-control border border-hairline bg-surface-page p-2.5">
                            <SectionLabel as="dt">Class balance</SectionLabel>
                            <dd className="mt-1 font-figure text-ui-xs text-zinc-200">
                                {audit.wins}W / {audit.losses}L / {audit.evens}E
                            </dd>
                            <span className="text-ui-2xs text-zinc-500">
                                {audit.winRatePct !== null ? `${audit.winRatePct}% win rate` : 'No resolved rows'}
                            </span>
                        </div>
                        <div className="rounded-control border border-hairline bg-surface-page p-2.5">
                            <SectionLabel as="dt">Readiness</SectionLabel>
                            <dd className="mt-1 font-figure text-ui-base font-semibold capitalize text-zinc-100">{audit.readiness}</dd>
                            <span className="text-ui-2xs text-zinc-500">{audit.openCount} open · {audit.neverTriggeredCount} unfilled</span>
                        </div>
                    </dl>

                    <section>
                        <SectionLabel as="h4">Chronological 70 / 15 / 15 splits (zero timestamp overlap)</SectionLabel>
                        <div className="mt-1.5 grid grid-cols-3 gap-2">
                            {audit.splits.map(s => (
                                <div key={s.name} className="rounded-control border border-hairline bg-surface-page px-2.5 py-2 font-figure text-ui-xs">
                                    <div className="flex items-center justify-between text-zinc-200">
                                        <span className="capitalize">{s.name}</span>
                                        <span className="font-semibold">{s.count}</span>
                                    </div>
                                    <p className="mt-0.5 text-ui-2xs text-zinc-500">
                                        {fmtDate(s.minAtMs)} → {fmtDate(s.maxAtMs)}
                                    </p>
                                </div>
                            ))}
                        </div>
                    </section>

                    <section>
                        <SectionLabel as="h4">Feature completeness (never zero-filled)</SectionLabel>
                        <ul className="mt-1.5 space-y-1.5 rounded-control border border-hairline bg-surface-page p-3">
                            {audit.completeness.map(row => (
                                <li key={row.feature} className="flex items-center gap-3 text-ui-xs">
                                    <span className="w-40 shrink-0 text-zinc-300">{row.label}</span>
                                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                                        <div className="h-full bg-zinc-300" style={{ width: `${Math.min(100, row.pct)}%` }} />
                                    </div>
                                    <span className="w-24 shrink-0 text-right font-figure text-ui-2xs text-zinc-400">
                                        {row.present}/{row.total} ({row.pct.toFixed(0)}%)
                                    </span>
                                </li>
                            ))}
                        </ul>
                    </section>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-3">
                        <div className="flex flex-wrap items-center gap-2">
                            <Button disabled={busyExport || loading || records.length === 0} onClick={() => void handleExport('corpus')}>Export Corpus JSONL</Button>
                            <Button disabled={busyExport || loading || records.length === 0} onClick={() => void handleExport('tabular')}>Export Tabular CSV</Button>
                            <Button disabled={busyExport || loading || records.length === 0} onClick={() => void handleExport('sft')}>Export SFT JSONL</Button>
                        </div>
                        {note && <span role="status" className="text-ui-xs text-zinc-400">{note}</span>}
                    </div>
                </div>
            </div>
        </div>
    );

    return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
};

export default TrainingDatasetModal;
