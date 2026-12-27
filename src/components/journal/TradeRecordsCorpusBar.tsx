/**
 * TradeRecordsCorpusBar — compact monochrome toolbar for zero-lookahead
 * indicator/aftermath backfill and 3-format ML corpus exports, plus the
 * post-exit Aftermath readout inside each trade record.
 */
import React, { useEffect, useRef, useState } from 'react';
import type { LoggedTrade, TradeIndicatorSnapshot } from '../../types/trade';
import type { TradeAftermath, UnifiedTrainingRecord } from '../../types/training';
import { outcomeText } from '../../utils/outcomeTone';
import { Button } from '../ui/Button';
import { SectionLabel } from '../ui/SectionLabel';

export interface ArchiveOverlay {
    indicatorsAtEntry?: TradeIndicatorSnapshot | null;
    indicatorsAtExit?: TradeIndicatorSnapshot | null;
    aftermath?: TradeAftermath | null;
}

const AFTERMATH_LABELS: Record<TradeAftermath['classification'], string> = {
    stopped_out_before_run: 'Stopped out before run',
    good_stop_saved_loss: 'Good stop saved loss',
    exited_too_early: 'Exited too early',
    clean_exit: 'Clean exit',
    inconclusive: 'Inconclusive',
};

/**
 * Index archived trade rows by `${kind}:${id}` AND, for paper trades, also by
 * `paper:${provenance.positionId}` so `TradeRecord.id` (raw positionId) matches
 * archived `LoggedTrade.id` (`paper-${positionId}`).
 */
export const buildArchiveOverlayMap = (
    archived: readonly UnifiedTrainingRecord[],
): Map<string, ArchiveOverlay> => {
    const map = new Map<string, ArchiveOverlay>();
    for (const row of archived) {
        if (row.recordType !== 'paper_trade' && row.recordType !== 'real_trade') continue;
        const kind = row.recordType === 'paper_trade' ? 'paper' : 'real';
        const overlay: ArchiveOverlay = {
            indicatorsAtEntry: (row.decision.indicatorsAtEntry as TradeIndicatorSnapshot | null) ?? null,
            indicatorsAtExit: (row.outcome.indicatorsAtExit as TradeIndicatorSnapshot | null) ?? null,
            aftermath: (row.outcome.aftermath as TradeAftermath | null) ?? null,
        };
        map.set(`${kind}:${row.id}`, overlay);
        const posId = typeof row.provenance.positionId === 'string' ? row.provenance.positionId : null;
        if (kind === 'paper' && posId) {
            map.set(`paper:${posId}`, overlay);
        } else if (kind === 'paper' && row.id.startsWith('paper-')) {
            map.set(`paper:${row.id.slice('paper-'.length)}`, overlay);
        }
    }
    return map;
};

export const AftermathSection: React.FC<{ aftermath: TradeAftermath }> = ({ aftermath }) => (
    <section data-testid="trade-record-aftermath" className="space-y-2 rounded-card border border-hairline bg-surface-page/40 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
            <SectionLabel as="h4">Post-exit aftermath</SectionLabel>
            <span className="rounded-badge border border-hairline px-1.5 py-0.5 text-ui-2xs text-zinc-300">
                {AFTERMATH_LABELS[aftermath.classification]}
            </span>
        </div>
        <p className="text-ui-xs text-zinc-300">{aftermath.summary}</p>
        <div className="flex flex-wrap gap-3 font-figure text-ui-xs text-zinc-400">
            {aftermath.points.map(pt => (
                <span key={pt.horizon} className="rounded-badge border border-hairline px-2 py-0.5">
                    +{pt.horizon}: <span className={outcomeText(pt.movePctFromExit > 0 ? 'win' : pt.movePctFromExit < 0 ? 'loss' : 'even')}>
                        {pt.movePctFromExit >= 0 ? '+' : ''}{pt.movePctFromExit.toFixed(2)}%
                    </span>
                    {pt.moveRFromExit !== null && ` (${pt.moveRFromExit >= 0 ? '+' : ''}${pt.moveRFromExit.toFixed(2)}R)`}
                </span>
            ))}
        </div>
    </section>
);

export const TradeRecordsCorpusBar: React.FC<{
    username: string;
    trades: readonly LoggedTrade[];
    onOverlaysUpdated: (map: Map<string, ArchiveOverlay>, archived: UnifiedTrainingRecord[]) => void;
    onOpenAuditor: () => void;
    status: string | null;
    onStatus: (msg: string | null) => void;
}> = ({ username, trades, onOverlaysUpdated, onOpenAuditor, onStatus }) => {
    const [backfilling, setBackfilling] = useState(false);
    const [exportingMl, setExportingMl] = useState(false);
    const [includeReplay, setIncludeReplay] = useState(true);
    const genRef = useRef(0);

    useEffect(() => {
        genRef.current += 1;
        setBackfilling(false);
        setExportingMl(false);
        onStatus(null);
    }, [username, onStatus]);

    const handleBackfill = async (): Promise<void> => {
        if (backfilling) return;
        const myGen = genRef.current;
        const targetUser = username;
        setBackfilling(true);
        onStatus('Scanning archive for missing indicators and aftermath…');
        try {
            const [{ backfillTrainingCorpus }, { readTrainingArchive }] = await Promise.all([
                import('../../services/journal/indicatorBackfill'),
                import('../../services/learning/trainingData/trainingArchive'),
            ]);
            const res = await backfillTrainingCorpus({
                user: targetUser,
                trades,
                onProgress: (done, total) => {
                    if (genRef.current === myGen) onStatus(`Backfilling ${done}/${total}…`);
                },
            });
            if (genRef.current !== myGen) return;
            const archived = await readTrainingArchive(targetUser);
            if (genRef.current !== myGen) return;
            onOverlaysUpdated(buildArchiveOverlayMap(archived), archived);
            const totalFilled = res.entryIndicatorsFilled + res.exitIndicatorsFilled + res.aftermathsFilled;
            onStatus(
                totalFilled > 0
                    ? `Backfilled ${res.entryIndicatorsFilled} entry · ${res.exitIndicatorsFilled} exit · ${res.aftermathsFilled} aftermath.`
                    : res.scanned === 0
                        ? 'All archived records already have indicators and aftermath.'
                        : `Scanned ${res.scanned} records; historical candles were unavailable.`,
            );
        } catch (err) {
            if (genRef.current === myGen) {
                onStatus(err instanceof Error ? err.message : 'Backfill failed.');
            }
        } finally {
            if (genRef.current === myGen) setBackfilling(false);
        }
    };

    const handleMlExport = async (format: 'corpus' | 'tabular' | 'sft'): Promise<void> => {
        if (exportingMl) return;
        const myGen = genRef.current;
        const targetUser = username;
        setExportingMl(true);
        onStatus(null);
        try {
            const [{ syncTrainingArchive }, fmt, exp] = await Promise.all([
                import('../../services/learning/trainingData/trainingArchive'),
                import('../../utils/trainingCorpusExport'),
                import('../../services/infrastructure/ExportService'),
            ]);
            const all = await syncTrainingArchive({ user: targetUser, trades });
            if (genRef.current !== myGen) return;
            if (all.length === 0) {
                onStatus('No signals, declines, or trades in the corpus yet.');
                return;
            }
            const stamp = new Date().toISOString().slice(0, 10);
            const expOpts = { includeReplayPractice: includeReplay };
            const content = format === 'corpus'
                ? fmt.formatTrainingCorpusJsonl(all, expOpts)
                : format === 'tabular'
                    ? fmt.formatTrainingTabularCsv(all, expOpts)
                    : fmt.formatTrainingSftJsonl(all, expOpts);
            const filename = format === 'corpus'
                ? `training-corpus-${stamp}.jsonl`
                : format === 'tabular'
                    ? `training-tabular-${stamp}.csv`
                    : `training-sft-${stamp}.jsonl`;
            const exportedCount = format === 'tabular'
                ? Math.max(0, content.split('\n').filter(Boolean).length - 1)
                : content.split('\n').filter(Boolean).length;
            if (exportedCount === 0) {
                onStatus(format === 'sft'
                    ? 'No resolved records available for SFT export yet.'
                    : 'No matching records after current replay filter.');
                return;
            }
            const out = await exp.exportTextAsFile(content, filename);
            if (genRef.current !== myGen) return;
            onStatus(out.success ? `Exported ${exportedCount} records to ${filename}.` : (out.error ?? 'Export failed.'));
        } catch (err) {
            if (genRef.current === myGen) {
                onStatus(err instanceof Error ? err.message : 'ML export failed.');
            }
        } finally {
            if (genRef.current === myGen) setExportingMl(false);
        }
    };

    return (
        <>
            <button
                type="button"
                aria-pressed={includeReplay}
                data-testid="trade-records-ml-replay-toggle"
                title="Include or exclude Replay Practice drills in ML corpus exports"
                onClick={() => setIncludeReplay(v => !v)}
                className={`h-7 rounded-control border border-hairline px-2 text-ui-xs transition-colors ${includeReplay ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}
            >
                Replay: {includeReplay ? 'On' : 'Off'}
            </button>
            <Button data-testid="trade-records-dataset-audit" title="Inspect corpus completeness, class balance, 70/15/15 chronological splits, and exports" onClick={onOpenAuditor}>
                Dataset auditor
            </Button>
            <Button data-testid="trade-records-backfill" disabled={backfilling} title="Fill missing historical entry/exit indicators and post-exit aftermath from closed candles" onClick={() => void handleBackfill()}>
                {backfilling ? 'Backfilling…' : 'Backfill indicators'}
            </Button>
            <Button data-testid="trade-records-ml-jsonl" disabled={exportingMl} title="Unified signals, passes, and trades as structured JSONL" onClick={() => void handleMlExport('corpus')}>
                Corpus JSONL
            </Button>
            <Button data-testid="trade-records-ml-csv" disabled={exportingMl} title="Flat X_/y_ matrix for LightGBM, XGBoost, or PyTorch" onClick={() => void handleMlExport('tabular')}>
                Tabular CSV
            </Button>
            <Button data-testid="trade-records-ml-sft" disabled={exportingMl} title="Chat fine-tuning prompt/completion pairs from resolved records" onClick={() => void handleMlExport('sft')}>
                SFT JSONL
            </Button>
        </>
    );
};
