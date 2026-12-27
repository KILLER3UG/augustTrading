import React from 'react';
import { Download } from './Icons';
import { useAutoUpdate } from '../../hooks/useAutoUpdate';
import { DONE } from '../../utils/runStatus';
import { downloadPercent, shouldShowUpdateButton } from '../../utils/updateAvailability';

/**
 * The button for updates in the header. Shown only when there is a newer version, while it loads, and when it is ready.
 * To check by hand, use Settings > Profile.
 */

/** A dot when there is an update, for when the column is hidden. */
export const useUpdateStatusDot = (): React.ReactNode => {
    const { isElectron, appVersion, updateStatus } = useAutoUpdate();
    if (!isElectron || !shouldShowUpdateButton(updateStatus, appVersion)) return null;

    const { status, version } = updateStatus;
    const percent = downloadPercent(updateStatus.progress);
    const dot = (label: string, className: string) => (
        <span
            aria-hidden
            title={label}
            className={`block h-2 w-2 rounded-full ${className}`}
        />
    );

    if (status === 'available') {
        return dot(`Update v${version} available`, 'bg-zinc-100');
    }
    if (status === 'downloading') {
        return dot(
            percent ? `Downloading update — ${percent}%` : 'Downloading update…',
            'bg-zinc-300',
        );
    }
    if (status === 'downloaded') {
        return dot('Update ready — restart to install', DONE.dot);
    }
    return null;
};

export const UpdateButton: React.FC<{ className?: string }> = ({ className = '' }) => {
    const { isElectron, appVersion, updateStatus, downloadUpdate, installUpdate } = useAutoUpdate();

    if (!isElectron || !shouldShowUpdateButton(updateStatus, appVersion)) {
        return null;
    }

    const { status, version } = updateStatus;
    const percent = downloadPercent(updateStatus.progress);
    const baseClasses =
        'inline-flex h-6 items-center justify-center gap-1.5 rounded-control px-2 text-ui-2xs font-medium transition-colors duration-[150ms] ease-[var(--ease-snappy)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-400';

    if (status === 'available') {
        return (
            <button
                type="button"
                data-testid="update-button"
                data-update-status="available"
                onClick={downloadUpdate}
                className={`${baseClasses} border border-hairline bg-surface-panel text-zinc-200 hover:border-line hover:bg-zinc-800 hover:text-zinc-100 ${className}`}
                aria-label={`Download update version ${version}`}
                title={`Download update v${version}`}
            >
                <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>Update v{version}</span>
            </button>
        );
    }

    if (status === 'downloading') {
        return (
            <div
                data-testid="update-button"
                data-update-status="downloading"
                role="status"
                aria-live="polite"
                className={`${baseClasses} border border-hairline bg-surface-panel font-figure tabular-nums text-zinc-300 ${className}`}
                title={`Downloading update${version ? ` v${version}` : ''}`}
            >
                <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{percent ? `↓ ${percent}%` : 'Downloading…'}</span>
            </div>
        );
    }

    if (status === 'downloaded') {
        return (
            <button
                type="button"
                data-testid="update-button"
                data-update-status="downloaded"
                onClick={installUpdate}
                className={`${baseClasses} border border-line bg-zinc-100 text-zinc-950 hover:bg-white ${className}`}
                aria-label={`Restart to update to version ${version ?? ''}`}
                title={`Restart to update to v${version ?? ''}`}
            >
                <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{version ? `Update v${version} · Restart` : 'Update · Restart'}</span>
            </button>
        );
    }

    return null;
};

export default UpdateButton;
