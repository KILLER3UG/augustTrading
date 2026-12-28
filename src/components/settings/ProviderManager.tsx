/** Settings > Models: the list of AI providers, and in the same place the page to add or change one. */

import React, { useState } from 'react';
import type { ProviderConfig } from '../../types/provider';
import { isProviderReady } from '../../utils/providerUtils';
import { useConfirmDialog } from '../shared/ConfirmDialog';
import { Code, PlusIcon } from '../shared/Icons';
import { useToastActions } from '../shared/Toast';
import { LocalModelsCard } from './LocalModelsCard';
import ProviderConfigJsonModal from './ProviderConfigJsonModal';
import { ProviderEditor } from './providers/ProviderEditor';
import type { ProviderManagerProps } from './providers/providerManagerProps';
import { ProviderRow } from './providers/ProviderRow';
import { useProviderEditor } from './providers/useProviderEditor';

export type { ProviderManagerProps };

const ProviderManager: React.FC<ProviderManagerProps> = ({
    configs,
    isLoaded = true,
    onUpdateProvider,
    onAddCustomProvider,
    onRemoveProvider,
    onToggleProvider,
    onDirtyChange,
}) => {
    const { confirm, ConfirmDialogComponent } = useConfirmDialog();
    const toast = useToastActions();
    const editor = useProviderEditor({ onUpdateProvider, onAddCustomProvider, onDirtyChange, confirm });
    const [showConfigJson, setShowConfigJson] = useState(false);

    const deleteProvider = async (config: ProviderConfig): Promise<void> => {
        const ok = await confirm({
            title: `Delete ${config.name}?`,
            message: 'Removes this provider and its saved model catalog. Any chat using it will fall back cleanly to another ready provider.',
            confirmLabel: 'Delete',
            destructive: true,
        });
        if (!ok) return;
        await onRemoveProvider(config.id);
        toast.success('Provider removed', `${config.name} was deleted.`);
    };

    if (editor.draft) {
        return <ProviderEditor draft={editor.draft} editor={editor}>{ConfirmDialogComponent}</ProviderEditor>;
    }

    return (
        <div data-testid="settings-models-roster" className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                    <h3 className="text-ui-sm font-semibold text-zinc-100">Model providers</h3>
                    <p className="text-ui-2xs text-zinc-500">
                        {configs.length === 0
                            ? 'Add any OpenAI, Anthropic, Gemini, OpenRouter, or local gateway.'
                            : `${configs.filter(isProviderReady).length} of ${configs.length} ready for chat and analysis.`}
                    </p>
                </div>
                <button
                    type="button"
                    onClick={() => setShowConfigJson(true)}
                    data-testid="open-config-json-btn"
                    className="flex h-7 items-center gap-1.5 rounded-control border border-hairline bg-surface-panel px-2.5 text-ui-2xs font-medium text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                >
                    <Code className="h-3.5 w-3.5" aria-hidden="true" />
                    Open configuration
                </button>
            </div>

            {isLoaded ? (
                <div className="space-y-2">
                    {configs.map(config => (
                        <ProviderRow
                            key={config.id}
                            config={config}
                            onToggle={() => void onToggleProvider(config.id)}
                            onEdit={() => editor.openExisting(config)}
                            onDelete={() => void deleteProvider(config)}
                        />
                    ))}
                    <button
                        type="button"
                        onClick={editor.openNew}
                        data-testid="add-model-provider-btn"
                        className="flex h-11 w-full items-center justify-center gap-2 rounded-bubble border border-dashed border-zinc-700 bg-surface-page/60 text-ui-dense font-medium text-zinc-300 transition-colors hover:border-zinc-500 hover:bg-surface-panel/60 hover:text-zinc-100"
                    >
                        <PlusIcon className="h-4 w-4" aria-hidden="true" />
                        Add model provider
                    </button>
                </div>
            ) : (
                <div className="rounded-bubble border border-hairline bg-surface-panel/40 px-4 py-6 text-center text-ui-dense text-zinc-500">
                    Loading providers…
                </div>
            )}

            {isLoaded && (
                <LocalModelsCard configs={configs} onAddCustomProvider={onAddCustomProvider} onUpdateProvider={onUpdateProvider} />
            )}
            {showConfigJson && (
                <ProviderConfigJsonModal configs={configs} onClose={() => setShowConfigJson(false)} />
            )}
            {ConfirmDialogComponent}
        </div>
    );
};

export default React.memo(ProviderManager);
