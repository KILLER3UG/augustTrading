import React from 'react';
import { APP_NAME, APP_VERSION } from '../../../constants/version';
import { ChevronLeftIcon, ChevronRight, Search, SearchIcon, X } from '../../shared/Icons';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import type { SettingsTab } from '../settingsSections';
import { NavTabButton } from './NavTabButton';
import { entryOf, findControls, groupOf, NAV_GROUPS, pageMatches, type SettingsSearchHit } from './settingsNav';

interface SettingsSidebarProps {
    collapsed: boolean;
    activeTab: SettingsTab;
    onSelect: (tab: SettingsTab) => void;
    query: string;
    onQuery: (query: string) => void;
    onJump: (hit: SettingsSearchHit) => void;
    /** The number at "Trade Log". */
    tradeCount: number;
    onClose: () => void;
}

/** The controls that the search found, above the pages. */
const SearchResults: React.FC<{ hits: SettingsSearchHit[]; onJump: (hit: SettingsSearchHit) => void }> = ({ hits, onJump }) => (
    <div className="pb-3">
        <p className="ui-kicker px-2.5 pb-1">Results</p>
        <div className="space-y-0.5 motion-list">
            {hits.map(hit => (
                <button key={hit.id} type="button" onClick={() => onJump(hit)}
                    data-testid={`settings-search-${hit.id}`}
                    className="motion-press flex w-full flex-col items-start gap-0.5 rounded-control px-2.5 py-2 text-left transition-colors hover:bg-white/[0.05]">
                    <span className="text-ui-sm text-zinc-200">{hit.label}</span>
                    <span className="max-w-full truncate text-ui-2xs text-zinc-500">
                        {groupOf(hit.tab)?.title}
                        {' · '}{entryOf(hit.tab)?.label}
                    </span>
                </button>
            ))}
        </div>
    </div>
);

const SidebarFooter: React.FC = () => (
    <div className="shrink-0 border-t border-hairline px-3 py-2">
        <details className="group">
            <summary className="flex cursor-pointer select-none list-none items-center justify-between font-figure text-ui-xs text-zinc-600 hover:text-zinc-400">
                <span>Developer</span>
                <ChevronRight className="h-3 w-3 shrink-0 text-zinc-500 transition-transform duration-[var(--motion-fast)] ease-[var(--motion-ease)] group-open:rotate-90" aria-hidden="true" />
            </summary>
            <div className="mt-2 px-2 pb-1 text-ui-dense leading-5 text-zinc-500">
                Runtime errors and the thinking-leak bin moved
                to <span className="text-zinc-300">Learning → Health</span>.
            </div>
        </details>
        <p className="mt-2 text-center font-figure text-ui-xs text-zinc-600">
            {APP_NAME} v{APP_VERSION}
        </p>
    </div>
);

/** The menu on the left: search, then the pages in groups. It scrolls by itself. */
export const SettingsSidebar: React.FC<SettingsSidebarProps> = ({ collapsed, activeTab, onSelect, query, onQuery, onJump, tradeCount, onClose }) => {
    const needle = query.trim().toLowerCase();
    const hits = findControls(needle);
    const groups = NAV_GROUPS
        .map(group => ({ ...group, entries: group.entries.filter(entry => pageMatches(entry, needle)) }))
        .filter(group => group.entries.length > 0);
    return (
        <aside
            data-testid="settings-sidebar"
            aria-label="Settings sections"
            className={`shrink-0 overflow-hidden bg-surface-backdrop transition-[width] duration-200 ease-[var(--ease-out-expo)] ${collapsed ? 'w-0' : 'w-64'}`}
        >
            <div className={`flex h-full w-64 flex-col transition-[opacity,transform] duration-[var(--motion-base)] ease-[var(--motion-ease)] ${
                collapsed ? 'pointer-events-none -translate-x-3 opacity-0' : 'translate-x-0 opacity-100'
            }`}>
                <div className="px-3 pt-2.5">
                    <button type="button" onClick={onClose} data-testid="settings-back-to-app"
                        className="motion-press flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-ui-sm text-zinc-400 transition-colors hover:bg-white/[0.04] hover:text-zinc-100">
                        <ChevronLeftIcon className="h-4 w-4" aria-hidden="true" />
                        Back to app
                    </button>
                </div>
                <div className="px-3 pb-3 pt-2">
                    <div className="filter-field-quiet flex items-center gap-2 px-2.5">
                        <SearchIcon className="h-3.5 w-3.5 shrink-0 text-zinc-500" aria-hidden="true" />
                        <input
                            value={query}
                            onChange={e => onQuery(e.target.value)}
                            onKeyDown={e => {
                                if (e.key === 'Enter' && hits.length > 0) onJump(hits[0]);
                                if (e.key === 'Escape') { e.stopPropagation(); onQuery(''); }
                            }}
                            placeholder="Search settings..."
                            aria-label="Search settings"
                            className="min-h-7 w-full min-w-0 bg-transparent text-ui-sm text-zinc-200 placeholder-zinc-500 outline-none"
                        />
                        {needle && (
                            <button type="button" onClick={() => onQuery('')} aria-label="Clear search"
                                className="shrink-0 rounded-control p-0.5 text-zinc-500 transition-colors hover:text-zinc-200">
                                <X className="h-3 w-3" aria-hidden="true" />
                            </button>
                        )}
                    </div>
                </div>
                <nav className="min-h-0 flex-1 overflow-y-auto px-3 pb-8 custom-scrollbar">
                    {hits.length > 0 && <SearchResults hits={hits} onJump={onJump} />}
                    {groups.map(group => (
                        <div key={group.title} className="space-y-0.5 pt-2.5 first:pt-0">
                            <p className="ui-kicker px-2.5 pb-0.5">{group.title}</p>
                            {group.entries.map(entry => (
                                <NavTabButton
                                    key={entry.id}
                                    active={activeTab === entry.id}
                                    onClick={() => onSelect(entry.id)}
                                    icon={entry.icon}
                                    label={entry.label}
                                    badge={entry.id === 'journal' && tradeCount > 0 ? String(tradeCount) : undefined}
                                    sectionId={entry.id === 'journal' ? 'journal' : undefined}
                                />
                            ))}
                        </div>
                    ))}
                    {groups.length === 0 && hits.length === 0 && (
                        <EmptyState
                            compact
                            iconVariant="subtle"
                            align="start"
                            icon={<Search className="h-5 w-5" aria-hidden="true" />}
                            title={`Nothing matches "${query.trim()}"`}
                            action={
                                <Button data-testid="settings-nav-clear-search" onClick={() => onQuery('')}>
                                    Clear search
                                </Button>
                            }
                        />
                    )}
                </nav>
                <SidebarFooter />
            </div>
        </aside>
    );
};
