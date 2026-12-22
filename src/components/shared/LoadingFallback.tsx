import React from 'react';

/**
 * LoadingFallback — the ONE chunk-load placeholder.
 *
 * There were three near-identical skeletons (SurfaceOutlet's SurfaceSkeleton,
 * SettingsMenu's TabFallback, LearnView's Fallback) and a dozen
 * `fallback={null}` sites, so a slow chunk either flashed a blank frame or a
 * different shape depending on where it loaded. This is the shared shape:
 * strictly matte zinc, no hue, no backdrop, small enough to stay out of the
 * entry chunk's way.
 *
 * `fallback={null}` is still correct for a boundary whose content is INVISIBLE
 * when idle (a closed modal, an overlay that renders null): a placeholder there
 * would paint chrome for something that is not on screen. A boundary that knows
 * its own visibility passes `open ? <LoadingFallback variant="dialog" /> : null`
 * (`components/shell/AppOverlays.tsx`), so an open before the chunk lands is
 * still answered.
 */
interface LoadingFallbackProps {
    /**
     * surface: a whole lazy workspace route
     * panel:   a lazy tab / settings body
     * inline:  one text line
     * control: a toolbar control's footprint (no layout shift)
     * dialog:  a lazy modal/drawer that was opened before its chunk landed —
     *          the panel shape on the modal backdrop, so the open is answered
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
