/**
 * NarrowTabsTrigger — 800px narrow-mode titlebar tab trigger + slide-down
 * session drawer (ported from OpenCode's `features/narrow/src/tabs.rs`).
 */

import React, { useState } from 'react';
import { useEscapeClose } from '../../hooks/useEscapeClose';

export interface NarrowTabItem {
    readonly id: string;
    readonly title: string;
    readonly busy?: boolean;
}

export interface NarrowTabsTriggerProps {
    tabs: readonly NarrowTabItem[];
    activeId: string;
    onSelectTab: (id: string) => void;
    onNewSession: () => void;
    onOpenSearch: () => void;
    onOpenSettings: () => void;
}

const NarrowTabsTrigger: React.FC<NarrowTabsTriggerProps> = ({
    tabs,
    activeId,
    onSelectTab,
    onNewSession,
    onOpenSearch,
    onOpenSettings,
}) => {
    const [open, setOpen] = useState(false);
    useEscapeClose(open, () => setOpen(false));

    const current = tabs.find(t => t.id === activeId) ?? tabs[0];
    const title = current?.title || 'New session';

    return (
        <div className="relative inline-flex min-w-0 items-center" data-testid="narrow-tabs-trigger-wrap">
            <button
                type="button"
                data-testid="narrow-tabs-trigger"
                aria-expanded={open}
                aria-label={`Open sessions (${tabs.length})`}
                onClick={() => setOpen(v => !v)}
                className={`hover-instant flex h-7 min-w-6 max-w-[220px] items-center gap-2 rounded-control border px-2 text-ui-dense ${
                    open
                        ? 'border-line bg-zinc-800 text-zinc-100'
                        : 'border-hairline bg-surface-panel/50 text-zinc-200 hover:border-line hover:bg-zinc-800'
                }`}
            >
                {current?.busy && (
                    <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-zinc-200 motion-reduce:animate-none" aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1 truncate">{title}</span>
                <span className="shrink-0 rounded-badge border border-hairline px-1 font-figure text-ui-2xs tabular-nums text-zinc-400">
                    {tabs.length}
                </span>
            </button>

            {open && (
                <>
                    <div className="fixed inset-0 z-shield" aria-hidden onClick={() => setOpen(false)} />
                    <div
                        data-testid="narrow-tabs-sheet"
                        className="motion-popover-down absolute left-0 top-full z-shield mt-1.5 w-64 rounded-card border border-hairline bg-surface-panel p-1.5 shadow-elevated"
                    >
                        <div className="max-h-56 space-y-0.5 overflow-y-auto custom-scrollbar">
                            {tabs.map(tab => (
                                <button
                                    key={tab.id}
                                    type="button"
                                    onClick={() => {
                                        onSelectTab(tab.id);
                                        setOpen(false);
                                    }}
                                    className={`hover-instant flex h-7 w-full items-center gap-2 rounded-control px-2 text-left text-ui-dense ${
                                        tab.id === activeId
                                            ? 'bg-zinc-800 font-medium text-zinc-100'
                                            : 'text-zinc-300 hover:bg-zinc-800/70 hover:text-zinc-100'
                                    }`}
                                >
                                    {tab.busy && (
                                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-300" aria-hidden="true" />
                                    )}
                                    <span className="min-w-0 flex-1 truncate">{tab.title}</span>
                                </button>
                            ))}
                        </div>
                        <div className="mt-1.5 space-y-0.5 border-t border-hairline pt-1.5">
                            <button
                                type="button"
                                onClick={() => { setOpen(false); onNewSession(); }}
                                className="hover-instant flex h-7 w-full items-center rounded-control px-2 text-left text-ui-dense text-zinc-200 hover:bg-zinc-800"
                            >
                                + New session
                            </button>
                            <div className="flex items-center gap-1">
                                <button
                                    type="button"
                                    onClick={() => { setOpen(false); onOpenSearch(); }}
                                    className="hover-instant flex h-7 flex-1 items-center justify-center rounded-control border border-hairline text-ui-xs text-zinc-300 hover:border-line hover:bg-zinc-800 hover:text-zinc-100"
                                >
                                    Search
                                </button>
                                <button
                                    type="button"
                                    onClick={() => { setOpen(false); onOpenSettings(); }}
                                    className="hover-instant flex h-7 flex-1 items-center justify-center rounded-control border border-hairline text-ui-xs text-zinc-300 hover:border-line hover:bg-zinc-800 hover:text-zinc-100"
                                >
                                    Settings
                                </button>
                            </div>
                        </div>
                    </div>
                </>
            )}
        </div>
    );
};

export default React.memo(NarrowTabsTrigger);
