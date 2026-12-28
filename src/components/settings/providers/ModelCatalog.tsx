import React, { useRef, useState } from 'react';
import type { ModelCatalogEntry } from '../../../types/provider';
import { PlusIcon, RefreshIcon } from '../../shared/Icons';
import { inputCls } from './fields';
import { ModelOverrides } from './ModelOverrides';
import type { BenchmarkProgress } from './ModelReadiness';
import { ModelRow } from './ModelRow';
import type { ProviderDraft } from './providerDraft';

interface ModelCatalogProps {
    draft: ProviderDraft;
    /** The row that shows its settings. */
    expandedIdx: number | null;
    setExpandedIdx: (idx: number | null) => void;
    fetching: boolean;
    onFetch: () => void;
    /** Undefined when the provider has no preset models. */
    onRestoreDefaults: (() => void) | undefined;
    onAdd: (id: string) => void;
    onUpdate: (idx: number, patch: Partial<ModelCatalogEntry>) => void;
    onMove: (from: number, to: number) => void;
    onRemove: (idx: number) => void;
    onMakeDefault: (id: string) => void;
    benchmark: BenchmarkProgress | null;
    onBenchmark: (idx: number) => void;
}

/** The provider's models, in the order in which the chat offers them. */
export const ModelCatalog: React.FC<ModelCatalogProps> = ({
    draft, expandedIdx, setExpandedIdx, fetching, onFetch, onRestoreDefaults, onAdd, onUpdate, onMove, onRemove,
    onMakeDefault, benchmark, onBenchmark,
}) => {
    const [adding, setAdding] = useState(false);
    const [newId, setNewId] = useState('');
    const draggedRef = useRef<number | null>(null);
    const { entries } = draft;

    const addTyped = (): void => {
        const id = newId.trim();
        if (!id) return;
        onAdd(id);
        setNewId('');
        setAdding(false);
    };
    const dropOn = (idx: number): void => {
        if (draggedRef.current !== null && draggedRef.current !== idx) onMove(draggedRef.current, idx);
        draggedRef.current = null;
    };

    return (
        <div
            data-testid="provider-model-catalog"
            className="rounded-bubble border border-hairline bg-surface-panel/40"
        >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-4 py-3">
                <div>
                    <h4 className="text-ui-sm font-semibold text-zinc-100">
                        Customized Model Catalog
                        <span className="ml-2 font-figure text-ui-2xs font-normal text-zinc-500">
                            {entries.length} model{entries.length === 1 ? '' : 's'}
                        </span>
                    </h4>
                    <p className="text-ui-2xs text-zinc-500">
                        Order here controls the composer picker. Expand any row to override context, vision, or reasoning.
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                    {onRestoreDefaults && (
                        <button
                            type="button"
                            onClick={onRestoreDefaults}
                            data-testid="catalog-restore-defaults-btn"
                            className="h-7 rounded-control border border-hairline bg-surface-page px-2.5 text-ui-2xs font-medium text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                        >
                            Restore defaults
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={() => setAdding(v => !v)}
                        data-testid="catalog-add-model-btn"
                        className="flex h-7 items-center gap-1 rounded-control border border-hairline bg-surface-page px-2.5 text-ui-2xs font-medium text-zinc-200 transition-colors hover:bg-zinc-800"
                    >
                        <PlusIcon className="h-3 w-3" aria-hidden="true" />
                        Add model
                    </button>
                    <button
                        type="button"
                        onClick={onFetch}
                        disabled={fetching}
                        data-testid="fetch-available-models-btn"
                        className="flex h-7 items-center gap-1.5 rounded-control bg-zinc-100 px-3 text-ui-2xs font-semibold text-zinc-950 transition-colors hover:bg-white disabled:opacity-40"
                    >
                        <RefreshIcon className={`h-3 w-3 ${fetching ? 'animate-spin' : ''}`} aria-hidden="true" />
                        {fetching ? 'Fetching…' : 'Fetch available models'}
                    </button>
                </div>
            </div>

            {adding && (
                <div className="flex items-center gap-2 border-b border-hairline bg-surface-page/60 px-4 py-2.5">
                    <input
                        value={newId}
                        onChange={e => setNewId(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addTyped(); } }}
                        placeholder="Exact model slug, e.g. deepseek/deepseek-r1"
                        aria-label="New model ID"
                        data-testid="catalog-new-model-input"
                        className={inputCls}
                    />
                    <button
                        type="button"
                        onClick={addTyped}
                        data-testid="catalog-new-model-confirm"
                        className="h-8 shrink-0 rounded-control bg-zinc-100 px-3 text-ui-dense font-semibold text-zinc-950 transition-colors hover:bg-white"
                    >
                        Add
                    </button>
                </div>
            )}

            <div className="divide-y divide-white/[0.05]">
                {entries.length === 0 && (
                    <div className="px-4 py-6 text-center text-ui-dense text-zinc-500">
                        No models selected yet. Click <span className="text-zinc-300">Fetch available models</span> or <span className="text-zinc-300">+ Add model</span>.
                    </div>
                )}
                {entries.map((entry, idx) => {
                    const expanded = expandedIdx === idx;
                    const update = (patch: Partial<ModelCatalogEntry>): void => onUpdate(idx, patch);
                    return (
                        <div
                            key={`${entry.id}-${idx}`}
                            data-testid={`catalog-model-row-${idx}`}
                            draggable
                            onDragStart={() => { draggedRef.current = idx; }}
                            onDragOver={e => e.preventDefault()}
                            onDrop={() => dropOn(idx)}
                            className="bg-surface-page/40"
                        >
                            <ModelRow
                                entry={entry}
                                idx={idx}
                                isLast={idx === entries.length - 1}
                                isDefault={draft.selectedModel === entry.id}
                                expanded={expanded}
                                knownContextWindow={draft.modelContextWindows?.[entry.id]}
                                onChange={update}
                                onMove={to => onMove(idx, to)}
                                onMakeDefault={() => onMakeDefault(entry.id)}
                                onToggleExpanded={() => setExpandedIdx(expanded ? null : idx)}
                                onRemove={() => onRemove(idx)}
                            />
                            {expanded && (
                                <ModelOverrides
                                    entry={entry}
                                    onChange={update}
                                    benchmark={benchmark}
                                    onBenchmark={() => onBenchmark(idx)}
                                />
                            )}
                        </div>
                    );
                })}
            </div>
        </div>
    );
};
