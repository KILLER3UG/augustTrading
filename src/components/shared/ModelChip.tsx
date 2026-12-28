/**
 * The button for the model in the composer. It shows the model and the thinking effort, opens ModelMenu, and stores the
 * choice and the stars. Tests find it by `composer-model-chip`.
 */
import type { RefreshModelsFn } from '../../types/provider';
import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown } from './Icons';
import ModelMenu from './ModelMenu';
import type { ModelMenuAnchor } from './modelMenu/menuPosition';
import { releaseEffortDial, retainEffortDial } from './effortDial';
import type { EffortChoice } from './effortScale';
import { effortChoiceOf } from './effortScale';
import type { ProviderConfig } from '../../types/provider';
import { isProviderReady, resolveProviderModelLabel } from '../../utils/providerUtils';
import { resolveContextWindow } from '../../utils/contextWindow';

interface ModelChipProps {
    providers: ProviderConfig[];
    /** `"<providerId>::<modelId>"`, the same encoding both homes write. */
    value: string;
    onChange: (value: string) => void;
    onRefreshModels?: RefreshModelsFn;
    /** Opens the settings for providers. Without it, the menu doesn't offer them. */
    onManageProviders?: () => void;
    /** Why the chosen model can't be used; shown in the tooltip. */
    issue?: string | null;
    /** What to name the current pick when nothing in the ready list matches it. */
    fallbackLabel?: string;
    /** The stored effort, 'auto' if never chosen. With `showEffort === false` (a bot) it isn't shown. */
    effort?: EffortChoice;
    onEffortChange?: (id: EffortChoice) => void;
    showEffort?: boolean;
    /** For the narrow dock: long names are cut. */
    compact?: boolean;
}

const ModelChip: React.FC<ModelChipProps> = ({
    providers, value, onChange, onManageProviders, onRefreshModels, issue, fallbackLabel,
    effort, onEffortChange, showEffort = true, compact = false,
}) => {
    const [open, setOpen] = useState(false);
    const [anchor, setAnchor] = useState<ModelMenuAnchor | null>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);

    // Ctrl/Cmd+Shift+E works only while a composer shows the effort.
    useEffect(() => {
        if (!showEffort || !onEffortChange || !effort) return;
        retainEffortDial();
        return () => { releaseEffortDial(); };
    }, [showEffort, onEffortChange, effort]);

    const ready = providers.filter(isProviderReady);
    const pairId = value.split('::')[0];
    const modelId = value.split('::').slice(1).join('::');
    const provider = ready.find(p => p.id === pairId) ?? null;
    const modelLabel = provider && provider.models.includes(modelId)
        ? resolveProviderModelLabel(provider, modelId)
        : null;
    const tierLabel = showEffort && effort ? effortChoiceOf(effort).label : null;
    // The full name with the provider, for the tooltip.
    const fullLabel = provider && modelLabel
        ? `${provider.name} · ${modelLabel}${tierLabel ? ` · ${tierLabel}` : ''}`
        : [fallbackLabel, tierLabel].filter(Boolean).join(' · ') || 'Select model';
    const windowLine = provider
        ? `${resolveContextWindow(provider).tokens.toLocaleString()} token window`
        : null;
    const tooltip = [fullLabel, windowLine].filter(Boolean).join(' · ');
    // On the button only model and effort, "Ernie 5.5 Flash · Max".
    const selectedLabel = provider && modelLabel
        ? `${modelLabel}${tierLabel ? ` · ${tierLabel}` : ''}`
        : fullLabel;

    const toggle = (): void => {
        if (open) { setOpen(false); return; }
        const r = triggerRef.current?.getBoundingClientRect();
        if (!r) return;
        setAnchor({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
        setOpen(true);
    };

    return (
        <div className="relative min-w-0 max-w-full overflow-hidden">
            <button type="button"
                ref={triggerRef}
                onClick={toggle}
                aria-label={`Model ${fullLabel}`}
                aria-expanded={open} aria-haspopup="menu"
                title={issue ? 'Model fallback active — re-pick a model' : tooltip}
                data-testid="composer-model-chip"
                className={`flex w-full min-w-0 max-w-full items-center gap-1.5 rounded-control px-2 py-1 text-ui-dense text-zinc-400 transition-colors hover:bg-white/[0.05] hover:text-zinc-100 ${compact ? 'sm:max-w-[min(100%,26rem)]' : 'sm:max-w-[min(100%,34rem)]'}`}>
                <span className="min-w-0 flex-1 truncate text-right" title={fullLabel}>{selectedLabel}</span>
                <ChevronDown className={`h-2.5 w-2.5 shrink-0 transition-transform duration-150 ease-[var(--ease-snappy)] ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
            </button>
            {open && anchor && (
                <ModelMenu
                    providers={providers}
                    value={value}
                    onChange={onChange}
                    effort={effort}
                    onEffortChange={onEffortChange}
                    showEffort={showEffort}
                    onManageProviders={onManageProviders}
                    onRefreshModels={onRefreshModels}
                    anchor={anchor}
                    onClose={() => setOpen(false)}
                    returnFocusTo={triggerRef.current}
                />
            )}
        </div>
    );
};

export default React.memo(ModelChip);
