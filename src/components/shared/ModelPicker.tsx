/**
 * The choice of a model in Settings. It opens the same menu as the composer (ModelMenu), so stars and filters are the
 * same. With `provider-model` the value is `"<provider>::<model>"`, with `model-only` just the model.
 */

import type { RefreshModelsFn } from '../../types/provider';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { ProviderConfig } from '../../types/provider';
import { formatModelDisplayName, isProviderReady, resolveProviderModelLabel } from '../../utils/providerUtils';
import { ChevronDownIcon } from './Icons';
import ModelMenu from './ModelMenu';
import type { ModelMenuAnchor } from './modelMenu/menuPosition';

type ModelPickerMode = 'provider-model' | 'model-only';

interface ModelPickerProps {
    /** All configured providers. */
    providers: ProviderConfig[];
    /** With provider-model `"provider::model"`, or only the model in older settings. With model-only the model. */
    value: string;
    /** Called when the user selects. Same format as `value`. */
    onChange: (value: string) => void;
    /** What to select. Default: 'provider-model'. */
    mode?: ModelPickerMode;
    /** Values to disable (grey out, not clickable). Used for deduplication. */
    disabledValues?: Set<string>;
    /** Show the "Manage providers" row at the foot of the provider panel. */
    onManageModels?: () => void;
    /** Triggers a fresh discovery of models from configured providers. */
    onRefreshModels?: RefreshModelsFn;
    /** Trigger button label. If omitted, shows current selection text. */
    placeholder?: string;
    /** Extra CSS classes for the trigger button. */
    className?: string;
    /** Small variant for inline use. */
    compact?: boolean;
}

// Which providers are ready is decided by `isProviderReady`, as everywhere.

const ModelPicker: React.FC<ModelPickerProps> = ({
    providers,
    value,
    onChange,
    mode = 'provider-model',
    disabledValues,
    onManageModels,
    onRefreshModels,
    placeholder = 'Select model',
    className = '',
    compact = false,
}) => {
    const [isOpen, setIsOpen] = useState(false);
    const [anchor, setAnchor] = useState<ModelMenuAnchor | null>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const readyProviders = useMemo(() => providers.filter(isProviderReady), [providers]);

    /**
     * What the menu marks and opens. With only a model, its provider is looked up; if none has it, the first one opens
     * with nothing marked.
     */
    const pairValue = useMemo(() => {
        if (mode === 'provider-model') return value.includes('::') ? value : '';
        const owner = readyProviders.find(p => p.models.includes(value));
        return owner ? `${owner.id}::${value}` : '';
    }, [mode, value, readyProviders]);

    const handlePick = useCallback((pair: string): void => {
        const modelId = pair.split('::').slice(1).join('::');
        onChange(mode === 'model-only' ? modelId : pair);
        setIsOpen(false);
    }, [mode, onChange]);

    /** Says so when the stored model is no longer available. */
    const displayText = useMemo((): string => {
        if (!value) return placeholder;
        if (mode === 'model-only' || !value.includes('::')) {
            const owner = readyProviders.find(p => p.models.includes(value));
            const label = owner ? resolveProviderModelLabel(owner, value) : (formatModelDisplayName(value) || value);
            return owner ? `${owner.name} · ${label}` : `${label} · unavailable`;
        }
        const [pid, ...rest] = value.split('::');
        const model = rest.join('::');
        const p = readyProviders.find(x => x.id === pid);
        if (!p) return `${formatModelDisplayName(model) || model} · unavailable`;
        return `${p.name} · ${resolveProviderModelLabel(p, model)}`;
    }, [value, mode, readyProviders, placeholder]);

    return (
        <div className={`relative inline-block ${className}`}>
            {/* The button: only the name and an arrow. */}
            <button
                ref={triggerRef}
                type="button"
                onClick={() => {
                    if (isOpen) { setIsOpen(false); return; }
                    const r = triggerRef.current?.getBoundingClientRect();
                    if (!r) return;
                    setAnchor({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
                    setIsOpen(true);
                }}
                aria-haspopup="menu"
                aria-expanded={isOpen}
                aria-label={`Model: ${displayText}`}
                data-testid="model-picker-trigger"
                title={displayText}
                className={`flex items-center gap-1.5 rounded-control text-zinc-200 transition-colors hover:bg-zinc-800 hover:text-white ${
                    compact ? 'px-2 py-1 text-ui-dense' : 'px-2.5 py-1.5 text-ui-base font-medium'
                }`}
            >
                <span className="max-w-[180px] truncate" title={displayText}>{displayText}</span>
                <ChevronDownIcon className={`h-3.5 w-3.5 shrink-0 text-zinc-500 transition-transform ${isOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
            </button>

            {isOpen && anchor && (
                <ModelMenu
                    providers={providers}
                    value={pairValue}
                    onChange={handlePick}
                    // The thinking tier belongs to a chat session, and a form
                    // field that picks a vision or memory model has no such row.
                    showEffort={false}
                    disabledValues={disabledValues}
                    onManageProviders={onManageModels}
                    onRefreshModels={onRefreshModels}
                    anchor={anchor}
                    onClose={() => setIsOpen(false)}
                    returnFocusTo={triggerRef.current}
                />
            )}
        </div>
    );
};

export default React.memo(ModelPicker);
