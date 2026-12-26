/**
 * PatternEdgeCard — monochrome Pattern Edge Matrix mounted on Trade Records.
 *
 * Aggregates across the unified training corpus (`signals` + `paper` + `real`)
 * by Session, ADX Regime, OI × Price Quadrant, BTC 1h Tide, or Pattern Tags.
 * Enforces `N >= 30` + chronological 70/30 holdout check before badging Edge
 * or Bleed.
 */
import React, { useMemo, useState } from 'react';
import type { UnifiedTrainingRecord } from '../../types/training';
import {
    computePatternEdgeMatrix,
    PATTERN_EDGE_MIN_SAMPLES,
    type EdgeDimension,
    type EdgeSourceFilter,
} from '../../services/journal/patternEdgeAnalytics';
import { outcomeChip, outcomeText } from '../../utils/outcomeTone';
import { SectionLabel } from '../ui/SectionLabel';

interface Props {
    records: readonly UnifiedTrainingRecord[];
}

const DIMENSIONS: ReadonlyArray<{ id: EdgeDimension; label: string }> = [
    { id: 'sessionUtc', label: 'Session' },
    { id: 'adxRegime', label: 'ADX regime' },
    { id: 'oiPriceQuadrant', label: 'OI quadrant' },
    { id: 'btcTrend1h', label: 'BTC 1h tide' },
    { id: 'patternTags', label: 'Pattern tags' },
];

const SOURCES: ReadonlyArray<{ id: EdgeSourceFilter; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'signal', label: 'Signals' },
    { id: 'paper_trade', label: 'Paper' },
    { id: 'real_trade', label: 'Real' },
];

const fmtR = (r: number | null): string => (r === null ? '—' : `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`);

export const PatternEdgeCard: React.FC<Props> = ({ records }) => {
    const [dimension, setDimension] = useState<EdgeDimension>('sessionUtc');
    const [source, setSource] = useState<EdgeSourceFilter>('all');
    const [includeReplay, setIncludeReplay] = useState(true);

    const rows = useMemo(
        () => computePatternEdgeMatrix(records, dimension, { source, includeReplayPractice: includeReplay }),
        [records, dimension, source, includeReplay],
    );

    if (records.length === 0) return null;

    return (
        <section data-testid="pattern-edge-card" className="space-y-2.5 rounded-card border border-hairline bg-surface-page/40 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                    <SectionLabel as="h3">Pattern edge matrix (N ≥ {PATTERN_EDGE_MIN_SAMPLES} + 70/30 holdout)</SectionLabel>
                    <p className="mt-0.5 text-ui-2xs text-zinc-500">
                        Raw counts below N={PATTERN_EDGE_MIN_SAMPLES}; Edge / Bleed unlocks only when the last 30% chronological holdout agrees.
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                    {SOURCES.map(s => (
                        <button
                            key={s.id}
                            type="button"
                            aria-pressed={source === s.id}
                            onClick={() => setSource(s.id)}
                            className={`h-6 rounded-control px-2 text-ui-2xs ${source === s.id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}
                        >
                            {s.label}
                        </button>
                    ))}
                    <button
                        type="button"
                        aria-pressed={includeReplay}
                        onClick={() => setIncludeReplay(v => !v)}
                        className={`h-6 rounded-control border border-hairline px-2 text-ui-2xs ${includeReplay ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}
                    >
                        Replay: {includeReplay ? 'On' : 'Off'}
                    </button>
                </div>
            </div>

            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Edge dimension">
                {DIMENSIONS.map(d => (
                    <button
                        key={d.id}
                        type="button"
                        aria-pressed={dimension === d.id}
                        onClick={() => setDimension(d.id)}
                        className={`h-6 rounded-control border border-hairline px-2 text-ui-2xs ${dimension === d.id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}
                    >
                        {d.label}
                    </button>
                ))}
            </div>

            {rows.length === 0 ? (
                <p className="py-2 text-ui-xs text-zinc-500">
                    No resolved corpus records have {DIMENSIONS.find(d => d.id === dimension)?.label.toLowerCase()} readings yet. Run Backfill indicators or keep logging signals.
                </p>
            ) : (
                <ul className="divide-y divide-hairline rounded-control border border-hairline">
                    {rows.slice(0, 10).map(row => (
                        <li key={row.bucket} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-ui-xs">
                            <span className="min-w-[120px] font-medium text-zinc-200">{row.bucket}</span>
                            <span className="font-figure text-zinc-400">
                                N={row.n} ({row.wins}W / {row.losses}L{row.evens > 0 ? ` / ${row.evens}E` : ''} · {row.winRatePct}%)
                            </span>
                            <span className={`font-figure ${outcomeText(row.expectancyR === null ? undefined : row.expectancyR > 0 ? 'win' : row.expectancyR < 0 ? 'loss' : 'even')}`}>
                                {fmtR(row.expectancyR)}
                            </span>
                            {row.verdict !== 'insufficient' && (
                                <span className="font-figure text-ui-2xs text-zinc-500" title={row.note}>
                                    IS {fmtR(row.inSampleExpectancyR)} · OOS {fmtR(row.holdoutExpectancyR)}
                                </span>
                            )}
                            <span
                                title={row.note}
                                className={`ml-auto rounded-badge px-1.5 py-0.5 text-ui-2xs font-medium ${
                                    row.verdict === 'edge'
                                        ? outcomeChip('win')
                                        : row.verdict === 'bleed'
                                            ? outcomeChip('loss')
                                            : 'border border-hairline text-zinc-400'
                                }`}
                            >
                                {row.verdict === 'edge'
                                    ? 'Edge'
                                    : row.verdict === 'bleed'
                                        ? 'Bleed'
                                        : row.verdict === 'unconfirmed'
                                            ? 'Unconfirmed OOS'
                                            : row.n >= PATTERN_EDGE_MIN_SAMPLES
                                                ? `Need ≥${PATTERN_EDGE_MIN_SAMPLES} dated R`
                                                : `Need N≥${PATTERN_EDGE_MIN_SAMPLES}`}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
};

export default PatternEdgeCard;
