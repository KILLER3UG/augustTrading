import React from 'react';
import { PROVIDER_PRESETS, type ProviderPresetDef } from '../../../services/providers/modelCatalogCore';
import { rovingKeyDown } from '../../shared/rovingKeys';
import type { AddTab } from './providerDraft';

const TABS: ReadonlyArray<{ id: AddTab; label: string }> = [
    { id: 'preset', label: 'Preset' },
    { id: 'custom', label: 'Custom model API' },
];

/** For a new provider: a known one, or an own address. */
export const ProviderPresetPicker: React.FC<{
    tab: AddTab;
    presetId: string;
    onTab: (tab: AddTab) => void;
    onPreset: (preset: ProviderPresetDef) => void;
}> = ({ tab, presetId, onTab, onPreset }) => (
    <div className="space-y-3">
        <div className="inline-flex rounded-control border border-hairline bg-surface-page p-0.5" role="tablist" onKeyDown={rovingKeyDown({ role: 'tab', activate: true })}>
            {TABS.map(({ id, label }) => (
                <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={tab === id}
                    tabIndex={tab === id ? 0 : -1}
                    data-testid={`provider-mode-${id}`}
                    onClick={() => onTab(id)}
                    className={`h-7 rounded-control px-3 text-ui-dense font-medium transition-colors ${
                        tab === id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                >
                    {label}
                </button>
            ))}
        </div>

        {tab === 'preset' && (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="provider-preset-grid">
                {PROVIDER_PRESETS.map(preset => (
                    <button
                        key={preset.id}
                        type="button"
                        data-testid={`provider-preset-${preset.id}`}
                        onClick={() => onPreset(preset)}
                        className={`flex min-h-[48px] flex-col items-start justify-center rounded-control border px-3 py-2 text-left transition-colors ${
                            presetId === preset.id
                                ? 'border-zinc-500 bg-zinc-800/80 text-zinc-100'
                                : 'border-hairline bg-surface-panel/50 text-zinc-300 hover:border-zinc-700 hover:bg-surface-panel'
                        }`}
                    >
                        <span className="text-ui-dense font-semibold">{preset.name}</span>
                        <span className="mt-0.5 line-clamp-1 font-figure text-ui-2xs text-zinc-500">
                            {preset.apiFormat}
                        </span>
                    </button>
                ))}
            </div>
        )}
    </div>
);
