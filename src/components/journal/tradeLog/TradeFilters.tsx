import React from 'react';
import { TradeOutcome } from '../../../types';
import { X } from '../../shared/Icons';
import type { TradeFilter } from './filterTrades';

interface TradeFiltersProps {
    filter: TradeFilter;
    onChange: (change: Partial<TradeFilter>) => void;
}

const TYPES: Array<[TradeFilter['type'], string]> = [['all', 'All'], ['scalp', '◆ Scalp'], ['swing', '◇ Swing']];
const OUTCOMES: Array<[TradeOutcome, string]> = [
    [TradeOutcome.WIN, 'Win'],
    [TradeOutcome.LOSS, 'Loss'],
    [TradeOutcome.PENDING, 'Open'],
    [TradeOutcome.ENTRY_NOT_HIT, 'No Entry'],
    [TradeOutcome.SKIPPED, 'Skipped'],
];
const SOURCES: Array<[TradeFilter['source'], string]> = [['all', 'All Sources'], ['real', 'Live'], ['simulated', 'Paper']];

const FilterButton: React.FC<{ label: string; active: boolean; onClick: () => void; testId?: string }> = ({ label, active, onClick, testId }) => (
    <button
        type="button"
        data-testid={testId}
        onClick={onClick}
        aria-pressed={active}
        className={`px-2.5 py-1 text-ui-dense font-medium rounded-full transition-colors ${
            active ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200 hover:bg-surface-panel'
        }`}
    >
        {label}
    </button>
);

const Divider: React.FC = () => <span className="w-px h-4 bg-white/10 mx-0.5" />;

/** The filters above the list: class, result, and real or paper. A second press on a result clears it. */
export const TradeFilters: React.FC<TradeFiltersProps> = ({ filter, onChange }) => (
    <div className="px-8 pt-2 pb-6 shrink-0 space-y-5">
        <div className="flex items-center gap-1.5 flex-wrap">
            {TYPES.map(([type, label]) => (
                <FilterButton key={type} label={label} active={filter.type === type} onClick={() => onChange({ type })} />
            ))}
            <Divider />
            {OUTCOMES.map(([outcome, label]) => (
                <FilterButton
                    key={outcome}
                    label={label}
                    active={filter.outcome === outcome}
                    onClick={() => onChange({ outcome: filter.outcome === outcome ? 'all' : outcome })}
                />
            ))}
            {filter.outcome !== 'all' && (
                <button
                    onClick={() => onChange({ outcome: 'all' })}
                    className="p-1 text-zinc-500 hover:text-zinc-300 rounded-control hover:bg-zinc-800 transition-colors"
                    aria-label="Clear outcome filter"
                >
                    <X className="h-3 w-3" aria-hidden="true" />
                </button>
            )}
            <Divider />
            {SOURCES.map(([source, label]) => (
                <FilterButton
                    key={source}
                    label={label}
                    testId={`trade-log-sim-filter-${source}`}
                    active={filter.source === source}
                    onClick={() => onChange({ source })}
                />
            ))}
        </div>
    </div>
);
