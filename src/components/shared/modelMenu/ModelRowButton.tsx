import React from 'react';
import StatusPill from '../../ui/StatusPill';
import { Check, StarIcon } from '../Icons';
import type { ModelRow } from './modelRows';

interface ModelRowButtonProps {
    row: ModelRow;
    selected: boolean;
    /** In a search the rows come from every provider. */
    showProvider: boolean;
    buttonRef: React.Ref<HTMLButtonElement>;
    onPick: () => void;
    onToggleStar: () => void;
}

/** One model: its name, its context window, and the star that puts it at the top. */
export const ModelRowButton: React.FC<ModelRowButtonProps> = ({
    row, selected, showProvider, buttonRef, onPick, onToggleStar,
}) => (
    <div data-testid={`model-row-${row.value}`}
        className={`flex items-center gap-1 rounded-control py-0.5 pl-1 pr-1.5 transition-colors ${row.disabled ? '' : 'hover:bg-zinc-800'}`}>
        <button type="button" role="menuitemradio" aria-checked={selected}
            data-row-value={row.value}
            ref={buttonRef}
            disabled={row.disabled}
            onClick={onPick}
            title={showProvider ? `${row.label} · ${row.providerName}` : row.label}
            className={`flex min-w-0 flex-1 items-center gap-2 rounded-control px-2 py-2 text-left text-ui-dense ${row.disabled ? 'cursor-not-allowed text-zinc-600' : 'text-zinc-300'}`}>
            <span className="min-w-0 truncate" title={row.label}>{row.label}</span>
            {showProvider && (
                <span className="shrink-0 truncate text-ui-2xs text-zinc-600" title={row.providerName}>{row.providerName}</span>
            )}
        </button>
        {row.context && (
            <span className="shrink-0 font-figure text-ui-2xs tabular-nums text-zinc-600" title={`${row.context} context window`}>{row.context}</span>
        )}
        {row.vision && <StatusPill tone="info" kicker className="shrink-0 px-1 py-0 text-ui-2xs opacity-70">Vision</StatusPill>}
        <button type="button" onClick={onToggleStar}
            aria-label={row.starred ? `Unstar ${row.label}` : `Star ${row.label}`}
            aria-pressed={row.starred}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-zinc-600 transition-colors hover:text-zinc-300">
            <StarIcon className={`h-3 w-3 ${row.starred ? 'text-zinc-300' : ''}`} fill={row.starred ? 'currentColor' : 'none'} aria-hidden="true" />
        </button>
        {selected && (
            <Check className="h-3.5 w-3.5 shrink-0 text-zinc-500" aria-hidden="true" />
        )}
    </div>
);
