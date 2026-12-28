import React from 'react';
import type { ProviderConfig } from '../../../types/provider';
import { formatModelDisplayName, isProviderReady } from '../../../utils/providerUtils';
import { DONE, TONE } from '../../../utils/runStatus';
import { TrashIcon } from '../../shared/Icons';
import ToggleSwitch from '../../shared/ToggleSwitch';

/** One provider in the list. */
export const ProviderRow: React.FC<{
    config: ProviderConfig;
    onToggle: () => void;
    onEdit: () => void;
    onDelete: () => void;
}> = ({ config, onToggle, onEdit, onDelete }) => {
    const ready = isProviderReady(config);
    const { selectedModel, models } = config;
    const modelName = selectedModel
        && (config.modelOverrides?.[selectedModel]?.displayName || formatModelDisplayName(selectedModel));
    return (
        <div
            data-testid={`provider-roster-row-${config.id}`}
            className="flex flex-wrap items-center gap-3 rounded-bubble border border-hairline bg-surface-panel/50 px-4 py-3 transition-colors hover:border-zinc-700"
        >
            <span
                aria-hidden="true"
                title={ready ? 'Ready' : 'Not ready (disabled, missing key, or no models)'}
                className={`h-2 w-2 shrink-0 rounded-full ${ready ? DONE.dot : 'bg-zinc-600'}`}
            />
            <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                    <span className="truncate text-ui-sm font-semibold text-zinc-100">
                        {config.name}
                    </span>
                    {!config.isBuiltIn && (
                        <span className="shrink-0 rounded-control border border-hairline bg-surface-page px-1.5 py-0.5 font-figure text-ui-2xs text-zinc-400">
                            Custom
                        </span>
                    )}
                </div>
                <p className="mt-0.5 truncate font-figure text-ui-2xs text-zinc-500">
                    {models.length} model{models.length === 1 ? '' : 's'}
                    {' · '}
                    {config.apiFormat}
                    {selectedModel ? ` · ${modelName}` : ''}
                </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
                <ToggleSwitch
                    checked={config.isEnabled}
                    onChange={onToggle}
                    label={`Toggle ${config.name}`}
                    testId={`provider-toggle-${config.id}`}
                />
                <button
                    type="button"
                    onClick={onEdit}
                    data-testid={`provider-edit-${config.id}`}
                    className="h-7 rounded-control border border-hairline bg-surface-page px-3 text-ui-dense font-medium text-zinc-200 transition-colors hover:bg-zinc-800 hover:text-white"
                >
                    Edit
                </button>
                <button
                    type="button"
                    onClick={onDelete}
                    aria-label={`Delete ${config.name}`}
                    data-testid={`provider-delete-${config.id}`}
                    className={`flex h-7 w-7 items-center justify-center rounded-control border border-hairline bg-surface-page text-zinc-400 transition-colors ${TONE.negative.hoverBorder} ${TONE.negative.hoverSurface} ${TONE.negative.hoverText}`}
                >
                    <TrashIcon className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
            </div>
        </div>
    );
};
