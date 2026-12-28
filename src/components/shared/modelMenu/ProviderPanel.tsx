import React, { useRef } from 'react';
import type { ProviderConfig } from '../../../types/provider';
import { Check } from '../Icons';
import { PROVIDER_PANEL_WIDTH } from './menuPosition';
import { providerKindLabel } from './modelRows';

interface ProviderPanelProps {
    panelRef: React.Ref<HTMLDivElement>;
    position: { top: number; left: number };
    providers: ProviderConfig[];
    activeId: string;
    onPick: (providerId: string) => void;
    onManageProviders?: () => void;
    onClose: () => void;
}

/** The list of providers beside the menu. */
export const ProviderPanel: React.FC<ProviderPanelProps> = ({
    panelRef, position: { top, left }, providers, activeId, onPick, onManageProviders, onClose,
}) => {
    const rowRefs = useRef(new Map<string, HTMLButtonElement>());

    const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
        e.stopPropagation();
        if (e.key === 'Escape') { onClose(); return; }
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        const ids = providers.map(p => p.id);
        const focused = document.activeElement as HTMLButtonElement | null;
        const index = Math.max(ids.indexOf(focused?.dataset?.prow ?? ''), 0);
        const next = Math.min(Math.max(index + (e.key === 'ArrowDown' ? 1 : -1), 0), ids.length - 1);
        rowRefs.current.get(ids[next])?.focus();
    };

    return (
        <div
            ref={panelRef}
            role="menu"
            aria-label="Provider"
            data-testid="model-menu-providers"
            onMouseDownCapture={(e) => e.stopPropagation()}
            onPointerDownCapture={(e) => e.stopPropagation()}
            onKeyDown={onKeyDown}
            style={{ top, left, width: PROVIDER_PANEL_WIDTH }}
            className="fixed z-flyout rounded-card border border-hairline bg-surface-panel p-1 shadow-elevated motion-popover-in"
        >
            <div className="custom-scrollbar max-h-64 overflow-y-auto">
                {providers.map(p => (
                    <button key={p.id} type="button" role="menuitemradio" aria-checked={p.id === activeId}
                        data-prow={p.id}
                        ref={el => { if (el) rowRefs.current.set(p.id, el); else rowRefs.current.delete(p.id); }}
                        title={`${p.name} — ${p.apiFormat}`}
                        onClick={() => onPick(p.id)}
                        className="flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 transition-colors hover:bg-zinc-800">
                        <Check className={`h-3 w-3 shrink-0 ${p.id === activeId ? 'text-zinc-100' : 'opacity-0'}`} aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate" title={p.name}>{p.name}</span>
                        <span className="shrink-0 font-figure text-ui-2xs tabular-nums text-zinc-500" title={`${p.models.length} models`}>{p.models.length}</span>
                        <span className="shrink-0 rounded-control border border-hairline px-1 text-ui-2xs first-letter:uppercase text-zinc-500" data-testid="model-menu-provider-kind">{providerKindLabel(p)}</span>
                    </button>
                ))}
            </div>
            {onManageProviders && (
                <button type="button" role="menuitem"
                    onClick={onManageProviders}
                    className="mt-1 block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200">
                    Manage providers
                </button>
            )}
        </div>
    );
};
