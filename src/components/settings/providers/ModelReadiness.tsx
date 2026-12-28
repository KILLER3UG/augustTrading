import React from 'react';
import { formatReadinessBadgeLabel } from '../../../services/providers/modelReadinessBenchmarkCore';
import type { ModelCatalogEntry } from '../../../types/provider';
import { DONE, TONE, toneClass } from '../../../utils/runStatus';

export interface BenchmarkProgress { modelId: string; completed: number; total: number }

type Result = NonNullable<ModelCatalogEntry['readinessBenchmark']>;

const badgeTone = (grade: Result['grade']): string => {
    if (grade === 'desk_ready') return `${DONE.strongBorder} ${DONE.surface} ${DONE.softText}`;
    if (grade === 'unreliable') return `${TONE.negative.strongBorder} ${toneClass('negative', 'surface')} ${toneClass('negative', 'softText')}`;
    return 'border-hairline bg-surface-panel text-zinc-300';
};

/** Tests if a model is good enough for the trading desk, and shows the last result. */
export const ModelReadiness: React.FC<{
    entry: ModelCatalogEntry;
    /** A test that runs, of any model. */
    progress: BenchmarkProgress | null;
    onRun: () => void;
}> = ({ entry, progress, onRun }) => {
    const result = entry.readinessBenchmark;
    return (
        <div className="space-y-2 border-t border-hairline pt-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                    <p className="text-ui-dense font-medium text-zinc-200">Desk readiness benchmark</p>
                    <p className="text-ui-2xs text-zinc-500">
                        Runs 6 deterministic checks (JSON, inverted bracket, chop refusal, live tape precedence, injection, Plan Mode).
                    </p>
                </div>
                <div className="flex items-center gap-2">
                    {result && (
                        <span
                            data-testid="model-readiness-badge"
                            className={`inline-flex min-h-[24px] items-center rounded-control border px-2 py-0.5 font-mono text-ui-2xs ${badgeTone(result.grade)}`}
                        >
                            {formatReadinessBadgeLabel(result)}
                        </span>
                    )}
                    <button
                        type="button"
                        data-testid="override-benchmark-btn"
                        disabled={progress !== null}
                        onClick={onRun}
                        className="flex h-7 min-w-[24px] items-center gap-1.5 rounded-control border border-hairline bg-surface-panel px-2.5 text-ui-2xs font-medium text-zinc-200 transition-colors hover:border-line hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                        {progress?.modelId === entry.id
                            ? `Testing ${Math.min(progress.completed + 1, progress.total)}/${progress.total}…`
                            : 'Benchmark model'}
                    </button>
                </div>
            </div>
            {result && result.checks.length > 0 && (
                <details className="rounded-control border border-hairline bg-surface-panel/60 px-2.5 py-1.5">
                    <summary className="flex min-h-[24px] cursor-pointer list-none items-center justify-between text-ui-2xs font-medium text-zinc-400 hover:text-zinc-200">
                        <span>
                            {result.passed}/{result.total} checks passed
                        </span>
                        <span className="font-figure text-zinc-500">
                            {result.testedAt.slice(0, 10)}
                        </span>
                    </summary>
                    <ul className="mt-1.5 space-y-1 border-t border-hairline pt-1.5">
                        {result.checks.map(check => (
                            <li key={check.id} className="flex items-start gap-2 text-ui-2xs leading-4 text-zinc-400">
                                <span className={`font-figure font-semibold ${check.ok ? DONE.text : toneClass('negative')}`}>
                                    {check.ok ? 'Pass' : 'Fail'}
                                </span>
                                <span className="font-mono text-zinc-300">{check.id}</span>
                                <span className="text-zinc-500">— {check.detail}</span>
                            </li>
                        ))}
                    </ul>
                </details>
            )}
        </div>
    );
};
