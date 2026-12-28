import React from 'react';
import { toggleInputModality } from '../../../services/providers/catalog/editCatalog';
import type { ModelCatalogEntry, PromptProfile } from '../../../types/provider';
import SelectMenu from '../../shared/SelectMenu';
import { Field, inputCls, selectTriggerCls } from './fields';
import { ModelReadiness, type BenchmarkProgress } from './ModelReadiness';
import { ReasoningLevels } from './ReasoningLevels';

const PROMPT_PROFILES: { value: PromptProfile; label: string }[] = [
    { value: 'auto', label: 'Auto' },
    { value: 'reasoning', label: 'Reasoning' },
    { value: 'standard', label: 'Standard' },
    { value: 'compact_local', label: 'Compact local' },
];

const INPUT_TYPES = [
    { key: 'text', label: 'Text' },
    { key: 'image', label: 'Image (Vision)' },
] as const;

/** Undefined for an empty or wrong field, so the app picks the limit. */
const tokenCount = (text: string): number | undefined => {
    const n = Number(text);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};

/** The settings of one model: its limits, what it can read, the desk test, and the thinking steps. */
export const ModelOverrides: React.FC<{
    entry: ModelCatalogEntry;
    onChange: (patch: Partial<ModelCatalogEntry>) => void;
    benchmark: BenchmarkProgress | null;
    onBenchmark: () => void;
}> = ({ entry, onChange, benchmark, onBenchmark }) => {
    const inputTypes = entry.inputTypes ?? { text: true, image: false };
    return (
        <div
            data-testid="catalog-model-overrides"
            className="space-y-3 border-t border-hairline bg-surface-page/80 px-4 py-3"
        >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="Context window (tokens)">
                    <input
                        type="number"
                        min={512}
                        step={1024}
                        data-testid="override-context-window"
                        value={entry.contextWindow ?? ''}
                        onChange={e => onChange({ contextWindow: tokenCount(e.target.value) })}
                        placeholder="e.g. 128000"
                        className={inputCls}
                    />
                </Field>
                <Field label="Max output tokens">
                    <input
                        type="number"
                        min={64}
                        step={256}
                        data-testid="override-max-output"
                        value={entry.maxOutputTokens ?? ''}
                        onChange={e => onChange({ maxOutputTokens: tokenCount(e.target.value) })}
                        placeholder="e.g. 8192"
                        className={inputCls}
                    />
                </Field>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-wrap items-center gap-4">
                    <span className="text-ui-2xs font-medium text-zinc-500">
                        Input types
                    </span>
                    {INPUT_TYPES.map(({ key, label }) => (
                        <label key={key} className="flex min-h-[24px] cursor-pointer items-center gap-2 text-ui-dense text-zinc-200">
                            <input
                                type="checkbox"
                                data-testid={`override-input-${key}`}
                                checked={inputTypes[key]}
                                onChange={e => onChange({ inputTypes: toggleInputModality(inputTypes, key, e.target.checked) })}
                                className="h-3.5 w-3.5 accent-zinc-100"
                            />
                            {label}
                        </label>
                    ))}
                </div>
                <Field label="Prompt profile">
                    <SelectMenu
                        value={entry.promptProfile ?? 'auto'}
                        onChange={val => onChange({ promptProfile: val === 'auto' ? undefined : val as PromptProfile })}
                        options={PROMPT_PROFILES}
                        aria-label={`Prompt profile for ${entry.id}`}
                        data-testid="override-prompt-profile"
                        triggerClassName={selectTriggerCls}
                    />
                </Field>
            </div>

            <ModelReadiness entry={entry} progress={benchmark} onRun={onBenchmark} />
            <ReasoningLevels entry={entry} onChange={onChange} />
        </div>
    );
};
