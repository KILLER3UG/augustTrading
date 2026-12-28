// Settings > AI setup: the providers with their keys, addresses and models. Which model is used is chosen only in the
// composer.
import React from 'react';
import ProviderManager, { type ProviderManagerProps } from '../ProviderManager';
import { SettingsPageHeader } from './shared';
import type { ProviderConfig } from '../../../types/provider';
import type { SettingsTabProps } from './types';

export interface ModelsTabProps extends SettingsTabProps {
    /** Turned on and with a key. */
    readyConfigProviders: ProviderConfig[];
    onUpdateProvider?: ProviderManagerProps['onUpdateProvider'];
    onAddCustomProvider?: ProviderManagerProps['onAddCustomProvider'];
    onRemoveProvider?: (id: string) => Promise<void>;
    onToggleProviderConfig?: (id: string) => Promise<void>;
    /** For the question about unsaved changes when Settings closes. */
    setIsDirty: (isDirty: boolean) => void;
}

const ModelsTab: React.FC<{ tab: ModelsTabProps }> = ({ tab: props }) => {
    const {
        providerConfigs,
        providerConfigsLoaded,
        readyConfigProviders,
        onUpdateProvider,
        onAddCustomProvider,
        onRemoveProvider,
        onToggleProviderConfig,
        setIsDirty,
    } = props;

    return (
        <div className="space-y-5 animate-fade-in min-h-0">
            <SettingsPageHeader
                title="AI setup"
                description="Connect a provider, then choose the model the desk answers with. That one active model drives every feature — there are no per-feature model picks."
            />
            {providerConfigsLoaded && readyConfigProviders.length === 0 && (
                <div className="rounded-bubble border border-hairline bg-surface-panel/60 p-4">
                    <h3 className="text-ui-base font-semibold text-zinc-100">Connect an AI service to get started</h3>
                    <p className="mt-1 text-ui-sm leading-relaxed text-zinc-400">
                        Add a provider below, paste its key, pick a model, then use Test before running your first analysis.
                    </p>
                </div>
            )}

            {providerConfigs && onUpdateProvider && onAddCustomProvider && onRemoveProvider && onToggleProviderConfig ? (
                <ProviderManager
                    configs={providerConfigs}
                    isLoaded={providerConfigsLoaded}
                    onUpdateProvider={onUpdateProvider}
                    onAddCustomProvider={onAddCustomProvider}
                    onRemoveProvider={onRemoveProvider}
                    onToggleProvider={onToggleProviderConfig}
                    onDirtyChange={setIsDirty}
                />
            ) : (
                <p className="text-ui-sm text-zinc-500">Provider configuration loading…</p>
            )}
        </div>
    );
};

export default ModelsTab;
