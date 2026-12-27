import React from 'react';

interface JournalProfileBarProps {
    profiles: readonly string[];
    activeUsername: string;
    selected: string;
    totalCount: number;
    countByProfile: ReadonlyMap<string, number>;
    onSelect: (profile: string) => void;
}

const pillClass = (active: boolean): string =>
    `px-2.5 py-1 rounded-full text-ui-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-400 ${
        active
            ? 'bg-zinc-800 text-zinc-100 ring-1 ring-white/[0.08]'
            : 'text-zinc-500 hover:text-zinc-200 hover:bg-surface-panel'
    }`;

export const JournalProfileBar: React.FC<JournalProfileBarProps> = ({
    profiles,
    activeUsername,
    selected,
    totalCount,
    countByProfile,
    onSelect,
}) => (
    <div data-testid="journal-profile-filter" role="group" aria-label="Filter by profile" className="flex items-center gap-1.5 overflow-x-auto custom-scrollbar">
        <span className="text-ui-2xs text-zinc-500 mr-1 shrink-0">Profile:</span>
        <button
            type="button"
            data-testid="journal-profile-pill-all"
            aria-pressed={selected === 'all'}
            onClick={() => onSelect('all')}
            className={pillClass(selected === 'all')}
        >
            All profiles ({totalCount})
        </button>
        {profiles.map(p => (
            <button
                key={p}
                type="button"
                data-testid={`journal-profile-pill-${p}`}
                aria-pressed={selected === p}
                onClick={() => onSelect(p)}
                className={pillClass(selected === p)}
            >
                {p}{p === activeUsername ? ' · active' : ''} ({countByProfile.get(p) ?? 0})
            </button>
        ))}
    </div>
);
