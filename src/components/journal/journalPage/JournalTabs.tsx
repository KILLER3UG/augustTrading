import type { FC, ReactNode } from 'react';
import { BookOpen, ChartBarIcon, HistoryIcon, TargetIcon } from '../../shared/Icons';
import { rovingKeyDown } from '../../shared/rovingKeys';
import type { JournalTab } from './useJournalTab';

const TABS: Array<{ id: JournalTab; label: string; icon: ReactNode }> = [
    { id: 'log', label: 'History', icon: <HistoryIcon className="w-4 h-4 shrink-0" aria-hidden="true" /> },
    { id: 'records', label: 'Records', icon: <BookOpen className="w-4 h-4 shrink-0" aria-hidden="true" /> },
    { id: 'signals', label: 'Signals', icon: <TargetIcon className="w-4 h-4 shrink-0" aria-hidden="true" /> },
    { id: 'analytics', label: 'Stats', icon: <ChartBarIcon className="w-4 h-4 shrink-0" aria-hidden="true" /> },
];

const JournalTabs: FC<{ active: JournalTab; onSelect: (tab: JournalTab) => void }> = ({ active, onSelect }) => (
    <div role="tablist" aria-label="Journal sections" onKeyDown={rovingKeyDown({ role: 'tab', activate: true })} className="flex items-center gap-2 overflow-x-auto custom-scrollbar">
        {TABS.map((tab) => {
            const isActive = active === tab.id;
            return (
                <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    id={`journal-tab-${tab.id}`}
                    data-testid={`journal-tab-${tab.id}`}
                    aria-selected={isActive}
                    aria-controls={`journal-panel-${active}`}
                    tabIndex={isActive ? 0 : -1}
                    onClick={() => onSelect(tab.id)}
                    className={`flex items-center gap-2 px-3.5 py-1.5 rounded-full text-ui-sm font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        isActive
                            ? 'bg-zinc-800 text-zinc-100 ring-1 ring-white/[0.06]'
                            : 'text-zinc-500 hover:text-zinc-200 hover:bg-surface-panel'
                    }`}
                >
                    <span className={isActive ? 'text-zinc-100' : 'text-zinc-500'}>{tab.icon}</span>
                    <span>{tab.label}</span>
                </button>
            );
        })}
    </div>
);

export default JournalTabs;
