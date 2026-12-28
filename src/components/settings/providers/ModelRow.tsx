import React from 'react';
import type { ModelCatalogEntry } from '../../../types/provider';
import { fmtCompactCount } from '../../../utils/formatters';
import { formatModelDisplayName } from '../../../utils/providerUtils';
import { DONE, TONE } from '../../../utils/runStatus';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, CloseIcon, GripVertical } from '../../shared/Icons';

const Badge: React.FC<{ className: string; children: React.ReactNode }> = ({ className, children }) => (
    <span className={`rounded-control border border-hairline bg-surface-panel px-1.5 py-0.5 font-figure text-ui-2xs ${className}`}>
        {children}
    </span>
);

const moveBtnCls = 'flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-zinc-500 transition-colors hover:bg-white/[0.06] hover:text-zinc-200 disabled:opacity-25';

interface ModelRowProps {
    entry: ModelCatalogEntry;
    idx: number;
    isLast: boolean;
    isDefault: boolean;
    expanded: boolean;
    /** From the provider, when the trader set none. */
    knownContextWindow: number | undefined;
    onChange: (patch: Partial<ModelCatalogEntry>) => void;
    onMove: (to: number) => void;
    onMakeDefault: () => void;
    onToggleExpanded: () => void;
    onRemove: () => void;
}

/** One model in the list: its place, id, name, and what it can do. */
export const ModelRow: React.FC<ModelRowProps> = ({
    entry, idx, isLast, isDefault, expanded, knownContextWindow, onChange, onMove, onMakeDefault, onToggleExpanded, onRemove,
}) => {
    const contextWindow = fmtCompactCount(entry.contextWindow ?? knownContextWindow);
    const Chevron = expanded ? ChevronDown : ChevronRight;
    return (
        <div className="flex flex-wrap items-center gap-1.5 px-3 py-2">
            <span
                title="Drag to reorder"
                className="flex h-6 w-5 shrink-0 cursor-grab items-center justify-center text-zinc-600 hover:text-zinc-300"
            >
                <GripVertical className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
            <button
                type="button"
                onClick={() => onMove(idx - 1)}
                disabled={idx === 0}
                aria-label={`Move ${entry.id} up`}
                data-testid={`catalog-move-up-${idx}`}
                className={moveBtnCls}
            >
                <ArrowUp className="h-3 w-3" aria-hidden="true" />
            </button>
            <button
                type="button"
                onClick={() => onMove(idx + 1)}
                disabled={isLast}
                aria-label={`Move ${entry.id} down`}
                data-testid={`catalog-move-down-${idx}`}
                className={moveBtnCls}
            >
                <ArrowDown className="h-3 w-3" aria-hidden="true" />
            </button>

            <button
                type="button"
                onClick={onMakeDefault}
                aria-label={`Set ${entry.id} as default model`}
                aria-pressed={isDefault}
                title={isDefault ? 'Default model for this provider' : 'Make default model'}
                className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full border transition-colors ${
                    isDefault
                        ? `${DONE.strongBorder} ${DONE.strongSurface} ${DONE.text}`
                        : 'border-zinc-700 text-transparent hover:border-zinc-500'
                }`}
            >
                <span className="h-2 w-2 rounded-full bg-current" />
            </button>

            <input
                value={entry.id}
                // Another id is another model, so it may cost money.
                onChange={e => onChange({ id: e.target.value, isFree: undefined, inputTypes: entry.inputTypes ?? { text: true, image: false } })}
                aria-label={`Model ID row ${idx + 1}`}
                data-testid={`catalog-model-id-${idx}`}
                className="min-w-[140px] flex-1 rounded-control border border-transparent bg-transparent px-2 py-1 font-figure text-ui-dense text-zinc-200 transition-colors hover:border-hairline focus:border-zinc-600 focus:bg-surface-page focus:outline-none"
            />
            <input
                value={entry.displayName ?? ''}
                onChange={e => onChange({ displayName: e.target.value || undefined })}
                placeholder={formatModelDisplayName(entry.id) || 'Display name'}
                aria-label={`Display name row ${idx + 1}`}
                data-testid={`catalog-display-name-${idx}`}
                className="min-w-[120px] flex-1 rounded-control border border-hairline bg-surface-page px-2 py-1 text-ui-dense text-zinc-200 placeholder-zinc-600 focus:border-zinc-500 focus:outline-none"
            />

            <div className="flex shrink-0 items-center gap-1">
                {contextWindow && <Badge className="tabular-nums text-zinc-400">{contextWindow}</Badge>}
                {entry.inputTypes?.image && <Badge className="text-zinc-300">Img</Badge>}
                {entry.reasoningEnabled && <Badge className="text-zinc-300">Think</Badge>}
            </div>

            <button
                type="button"
                onClick={onToggleExpanded}
                aria-expanded={expanded}
                aria-label={`Configure overrides for ${entry.id}`}
                data-testid={`catalog-expand-${idx}`}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
            >
                <Chevron className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
                type="button"
                onClick={onRemove}
                aria-label={`Remove ${entry.id}`}
                data-testid={`catalog-remove-${idx}`}
                className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-zinc-500 transition-colors ${TONE.negative.hoverSurface} ${TONE.negative.hoverText}`}
            >
                <CloseIcon className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
        </div>
    );
};
