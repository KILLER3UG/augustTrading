import React, { useRef } from 'react';
import type { ProviderConfig } from '../../../types/provider';
import { Box, ChevronRight, RefreshIcon, Search, X } from '../Icons';
import { providerKindLabel } from './modelRows';

interface ProviderRowProps {
    provider: ProviderConfig | null;
    open: boolean;
    onToggle: () => void;
}

/** The current provider. A click opens the list of providers. */
export const ProviderRow: React.FC<ProviderRowProps> = ({ provider, open, onToggle }) => (
    <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={open}
        data-testid="model-menu-provider-row"
        onClick={onToggle}
        title={`${provider?.name ?? 'No provider'} — ${provider?.apiFormat ?? ''}`}
        className="flex shrink-0 items-center gap-2 border-b border-hairline px-3 py-2.5 text-left transition-colors hover:bg-zinc-800">
        <Box className="h-4 w-4 shrink-0 text-zinc-400" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-ui-sm font-medium text-zinc-100" title={provider?.name ?? 'No ready provider'}>{provider?.name ?? 'No ready provider'}</span>
        {provider && (
            <span className="shrink-0 font-figure text-ui-2xs tabular-nums text-zinc-500" data-testid="model-menu-provider-count" title={`${provider.models.length} models`}>{provider.models.length}</span>
        )}
        {provider && (
            <span className="shrink-0 rounded-control border border-hairline px-1 text-ui-2xs first-letter:uppercase text-zinc-500">{providerKindLabel(provider)}</span>
        )}
        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-600" aria-hidden="true" />
    </button>
);

interface SearchBarProps {
    query: string;
    /** Null while nothing is searched. */
    matchCount: number | null;
    onQueryChange: (query: string) => void;
    onClear: () => void;
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
    canRefresh: boolean;
    refreshing: boolean;
    refresh: () => Promise<void>;
}

/** The title and the search in one row, above the part that scrolls. */
export const SearchBar: React.FC<SearchBarProps> = ({
    query, matchCount, onQueryChange, onClear, onKeyDown, canRefresh, refreshing, refresh,
}) => {
    const inputRef = useRef<HTMLInputElement>(null);
    return (
        <div className="flex shrink-0 items-center gap-2 border-b border-hairline px-3 py-2" data-testid="model-menu-search-bar">
            <span className="shrink-0 text-ui-2xs font-bold text-zinc-600">Models</span>
            {matchCount !== null && (
                <span className="shrink-0 text-ui-2xs tabular-nums text-zinc-500" data-testid="model-menu-count">
                    {matchCount}
                </span>
            )}
            <Search className="h-3.5 w-3.5 shrink-0 text-zinc-600" aria-hidden="true" />
            <input
                ref={inputRef}
                value={query}
                onChange={e => onQueryChange(e.target.value)}
                onKeyDown={onKeyDown}
                placeholder="Search models…"
                aria-label="Search models by name"
                data-testid="model-picker-search"
                className="min-w-0 flex-1 border-0 bg-transparent py-0.5 text-left text-ui-dense text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
            />
            {query && (
                <button type="button" data-testid="model-menu-search-clear" aria-label="Clear search"
                    onClick={() => { onClear(); inputRef.current?.focus(); }}
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200">
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
            )}
            {canRefresh && (
                <button type="button" data-testid="model-menu-refresh" aria-label="Refresh latest models"
                    title="Refresh latest models"
                    disabled={refreshing} aria-busy={refreshing}
                    onClick={() => void refresh()}
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 disabled:cursor-wait">
                    <RefreshIcon className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin motion-reduce:animate-none' : ''}`} aria-hidden="true" />
                </button>
            )}
        </div>
    );
};
