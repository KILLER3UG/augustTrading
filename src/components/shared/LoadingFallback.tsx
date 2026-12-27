import React from 'react';

/**
 * What shows while a part of the app loads. For something that isn't visible, such as a closed window, use null
 * instead; if it was already opened, use the `dialog` form (see `components/shell/AppOverlays.tsx`).
 */
interface LoadingFallbackProps {
    /**
     * surface: a whole page
     * panel: a tab
     * inline: a line of text
     * control: a button, in its size, so that nothing moves
     * dialog: a window that was opened before it had loaded
     */
    variant?: 'surface' | 'panel' | 'inline' | 'control' | 'dialog';
    label?: string;
}

export const LoadingFallback: React.FC<LoadingFallbackProps> = ({ variant = 'panel', label = 'Loading' }) => {
    if (variant === 'inline') {
        return <span className="text-ui-dense text-zinc-600" role="status" aria-label={label}>Loading…</span>;
    }
    if (variant === 'control') {
        return (
            <span
                className="motion-skeleton-delay inline-block h-6 w-16 animate-pulse rounded-control bg-surface-panel"
                role="status"
                aria-label={label}
            />
        );
    }
    if (variant === 'dialog') {
        return (
            <div className="motion-skeleton-delay fixed inset-0 z-modal flex items-center justify-center bg-black/70 p-4" role="status" aria-label={label}>
                <div className="flex w-full max-w-md flex-col gap-2 rounded-bubble border border-hairline bg-surface-panel p-6">
                    <div className="h-4 w-32 animate-pulse rounded-control bg-surface-raised" />
                    <div className="h-3 w-2/3 animate-pulse rounded-control bg-surface-raised" />
                    <div className="h-3 w-1/2 animate-pulse rounded-control bg-surface-raised" />
                </div>
            </div>
        );
    }
    if (variant === 'surface') {
        return (
            <div className="motion-skeleton-delay flex h-full min-h-0 w-full flex-col gap-3 bg-surface-page p-8" role="status" aria-label={label}>
                <div className="h-5 w-40 animate-pulse rounded-control bg-surface-panel" />
                <div className="h-3 w-1/2 animate-pulse rounded-control bg-surface-panel" />
                <div className="h-3 w-1/3 animate-pulse rounded-control bg-surface-panel" />
            </div>
        );
    }
    return (
        <div className="motion-skeleton-delay flex flex-col gap-2 p-6" role="status" aria-label={label}>
            <div className="h-4 w-32 animate-pulse rounded-control bg-surface-panel" />
            <div className="h-3 w-2/3 animate-pulse rounded-control bg-surface-panel" />
            <div className="h-3 w-1/2 animate-pulse rounded-control bg-surface-panel" />
        </div>
    );
};
