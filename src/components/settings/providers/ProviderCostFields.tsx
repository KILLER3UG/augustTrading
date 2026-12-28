import React, { useState } from 'react';
import { catalogEntriesToConfigFields } from '../../../services/providers/catalog/modelSettings';
import { resolveContextWindow } from '../../../utils/contextWindow';
import { ChevronDown, ChevronRight } from '../../shared/Icons';
import { inputCls } from './fields';
import type { ProviderDraft } from './providerDraft';

type NumberField = 'contextWindowTokens' | 'inputUsdPer1k' | 'outputUsdPer1k';

const FIELDS: ReadonlyArray<{ key: NumberField; label: string; placeholder: string; step?: string }> = [
    { key: 'contextWindowTokens', label: 'Provider context override', placeholder: 'Auto (1M)' },
    { key: 'inputUsdPer1k', label: 'Input USD / 1K tok', placeholder: 'Optional', step: '0.0001' },
    { key: 'outputUsdPer1k', label: 'Output USD / 1K tok', placeholder: 'Optional', step: '0.0001' },
];

/** The context window and prices for all models of the provider. Closed at first. */
export const ProviderCostFields: React.FC<{
    draft: ProviderDraft;
    onChange: (patch: Partial<ProviderDraft>) => void;
}> = ({ draft, onChange }) => {
    const [open, setOpen] = useState(false);
    const activeWindow = resolveContextWindow({
        id: draft.sourceId ?? draft.providerId,
        name: draft.name,
        selectedModel: draft.selectedModel || draft.entries[0]?.id || '',
        contextWindowTokens: draft.contextWindowTokens ? Number(draft.contextWindowTokens) : undefined,
        modelContextWindows: draft.modelContextWindows,
        modelOverrides: catalogEntriesToConfigFields(draft.entries).modelOverrides,
    });
    const Chevron = open ? ChevronDown : ChevronRight;
    return (
        <div className="rounded-bubble border border-hairline bg-surface-panel/30 px-4 py-2.5">
            <button
                type="button"
                onClick={() => setOpen(v => !v)}
                aria-expanded={open}
                className="flex h-6 w-full items-center justify-between text-left text-ui-2xs font-medium first-letter:uppercase text-zinc-500 hover:text-zinc-300"
            >
                <span>Provider defaults &amp; cost tracking ({activeWindow.tokens.toLocaleString()} tok active)</span>
                <Chevron className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            {open && (
                <div className="mt-3 grid grid-cols-1 gap-3 border-t border-hairline pt-3 sm:grid-cols-3">
                    {FIELDS.map(({ key, label, placeholder, step }) => (
                        <div key={key}>
                            <label className="mb-1 block text-ui-2xs text-zinc-500">{label}</label>
                            <input
                                type="number"
                                step={step}
                                value={draft[key]}
                                onChange={e => onChange({ [key]: e.target.value })}
                                placeholder={placeholder}
                                className={inputCls}
                            />
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
};
