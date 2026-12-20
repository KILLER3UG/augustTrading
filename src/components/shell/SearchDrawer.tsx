import React, { useEffect, useState } from 'react';
import type { UnifiedSessionSearchHit } from '../../services/trade/sessionSearchTool';
import type { TurnCitation } from '../../utils/turnCitation';

interface SearchDrawerProps {
    activeUsername: string | null | undefined;
    /** Opens the matched TURN (`hooks/useDeskNavigation.ts` › `openSessionTurn`). */
    onOpenTurn: (citation: TurnCitation) => void;
}

/**
 * The rail's Search row publishes `august:open-search`; this drawer is the
 * one listener and calls the app's one unified session search (Chat
 * conversations + Desk transcripts). No second index, no second search
 * surface: a hit opens through the same route the rail's Recent rows use.
 * Lifted out of `App` (O-105) unchanged; it mounts OUTSIDE `<main>`.
 */
const SearchDrawer: React.FC<SearchDrawerProps> = ({ activeUsername, onOpenTurn }) => {
    const [isSearchOpen, setIsSearchOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [searchHits, setSearchHits] = useState<UnifiedSessionSearchHit[]>([]);
    const [searchMessage, setSearchMessage] = useState('');

    useEffect(() => {
        const onOpenSearch = (): void => {
            setIsSearchOpen(true);
            setSearchQuery('');
            setSearchHits([]);
            setSearchMessage('');
        };
        window.addEventListener('august:open-search', onOpenSearch);
        return () => window.removeEventListener('august:open-search', onOpenSearch);
    }, []);

    useEffect(() => {
        if (!isSearchOpen || !searchQuery.trim()) {
            setSearchHits([]);
            setSearchMessage('');
            return;
        }
        let alive = true;
        const timer = window.setTimeout(() => {
            void import('../../services/trade/sessionSearchTool')
                .then(({ searchAllSessionsForTool }) =>
                    searchAllSessionsForTool({ query: searchQuery, limit: 8 }, Date.now(), activeUsername || undefined))
                .then(result => {
                    if (!alive) return;
                    setSearchHits(result.hits);
                    setSearchMessage(result.hits.length === 0
                        ? `No matches for “${searchQuery}”.`
                        : `${result.hits.length} match(es) · Chat ${result.matchedBySurface.chat} · Desk ${result.matchedBySurface.desk}`);
                });
        }, 120);
        return () => { alive = false; window.clearTimeout(timer); };
    }, [isSearchOpen, searchQuery, activeUsername]);

    if (!isSearchOpen) return null;
    return (
        <div
            data-testid="search-drawer"
            role="dialog"
            aria-label="Search conversations and sessions"
            className="motion-popover-down fixed right-4 top-16 z-shield flex max-h-[70vh] w-[380px] max-w-[calc(100vw-32px)] flex-col rounded-xl border border-white/[0.08] bg-surface-panel p-3 shadow-elevated"
        >
            <div className="flex items-center justify-between gap-2">
                <h2 className="text-ui-sm font-semibold text-zinc-100">Search</h2>
                <button
                    type="button"
                    aria-label="Close search"
                    title="Close"
                    data-testid="search-close"
                    onClick={() => setIsSearchOpen(false)}
                    className="flex h-7 w-7 items-center justify-center rounded-control text-ui-caption text-zinc-500 transition-colors hover:bg-white/[0.06] hover:text-zinc-200"
                >
                    ×
                </button>
            </div>
            <input
                autoFocus
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                onKeyDown={e => { if (e.key === 'Escape') setIsSearchOpen(false); }}
                aria-label="Search conversations and sessions"
                placeholder="Search conversations and sessions"
                data-testid="search-input"
                className="filter-field-quiet mt-2 w-full px-2.5 text-ui-caption text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
            />
            <div className="mt-2 min-h-0 max-h-80 space-y-1 overflow-y-auto custom-scrollbar" data-testid="search-results">
                {searchMessage && <p className="px-1 text-ui-2xs text-zinc-600" role="status">{searchMessage}</p>}
                {searchHits.map(hit => (
                    <button
                        key={`${hit.surface}-${hit.sessionId}-${hit.at}`}
                        type="button"
                        aria-label={`Open ${hit.title}`}
                        data-testid="search-hit"
                        onClick={() => {
                            // Lands on the matched TURN, not just the chat;
                            // a desk-only session opens in the dock.
                            onOpenTurn({ surface: hit.surface, sessionId: hit.sessionId, ...(hit.turnId ? { turnId: hit.turnId } : {}) });
                            setIsSearchOpen(false);
                        }}
                        className="block w-full rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-white/[0.05]"
                    >
                        <span className="block truncate font-mono text-ui-2xs uppercase tracking-wider text-zinc-600">
                            {hit.surface}{hit.symbol ? ` · ${hit.symbol}` : ''} · {hit.title}
                        </span>
                        <span className="mt-0.5 block text-ui-caption leading-5 text-zinc-400">{hit.excerpt}</span>
                    </button>
                ))}
            </div>
        </div>
    );
};

export default SearchDrawer;
