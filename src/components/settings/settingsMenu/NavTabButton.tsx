import React from 'react';

interface NavTabButtonProps {
    active: boolean;
    onClick: () => void;
    icon: React.ReactNode;
    label: string;
    badge?: string;
    /**
     * Only needed where the visible name changed, because tests and links use the old id ("Trade Log" is still
     * `settings-section-journal`).
     */
    sectionId?: string;
}

/** One page in the menu of Settings. */
export const NavTabButton: React.FC<NavTabButtonProps> = ({ active, onClick, icon, label, badge, sectionId }) => (
    <button
        type="button"
        onClick={onClick}
        data-testid={'settings-section-' + (sectionId ?? label.toLowerCase().replace(/[^a-z]+/g, '-'))}
        aria-current={active ? 'page' : undefined}
        aria-label={label}
        className={`motion-press flex w-full items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-ui-sm font-medium transition-colors ${
            active
                ? 'bg-zinc-800 text-zinc-100 ring-1 ring-white/[0.09]'
                : 'text-zinc-500 hover:bg-white/[0.04] hover:text-zinc-100'
        }`}
    >
        <span className="flex min-w-0 items-center gap-2.5">
            <span className={`shrink-0 ${active ? 'text-zinc-100' : 'text-zinc-500'}`}>{icon}</span>
            <span className="truncate" title={label}>{label}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5" aria-hidden="true">
            {badge && (
                <span className="rounded-full bg-zinc-700 px-1.5 py-0.5 font-figure text-ui-2xs font-bold leading-none text-zinc-200">
                    {badge}
                </span>
            )}
        </span>
    </button>
);
