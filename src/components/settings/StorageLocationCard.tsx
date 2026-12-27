/**
 * Shows where the journal is stored. In a browser it can be deleted when space runs out, so the trader should know. On
 * the same page as export and import.
 */

import React, { useEffect, useState } from 'react';
import { getStorageInfo } from '../../services/infrastructure/dbService';
import { getStoreFailure, storeBackendKind, storeLocation, type StoreFailure } from '../../services/infrastructure/storeBackend';
import { toneClass } from '../../utils/runStatus';
import { formatStorageBackendLabel } from '../../utils/uiFormatting';

interface StorageInfo {
    platform: string;
    storageType: 'files' | 'sqlite' | 'indexeddb';
    userCount: number;
}

/** Only browser storage can be cleared like that. */
const evictable = (info: StorageInfo): boolean => info.storageType === 'indexeddb';

export const StorageLocationCard: React.FC = () => {
    const [info, setInfo] = useState<StorageInfo | null>(null);
    const [failed, setFailed] = useState(false);
    // Chats and the notebook are files on the desktop. A write that failed is reported here too.
    const [filesLocation, setFilesLocation] = useState<string | null>(null);
    const [storeFailure, setStoreFailure] = useState<StoreFailure | null>(null);
    const backend = storeBackendKind();

    useEffect(() => {
        let alive = true;
        void (async (): Promise<void> => {
            try {
                const next = await getStorageInfo();
                if (alive) setInfo(next);
            } catch (err) {
                console.warn('[StorageLocationCard] Storage probe failed:', err);
                if (alive) setFailed(true);
            }
            const loc = await storeLocation();
            if (alive) {
                setFilesLocation(loc);
                setStoreFailure(getStoreFailure());
            }
        })();
        return () => { alive = false; };
    }, []);

    if (failed) {
        return (
            <div className="rounded-bubble border border-hairline bg-surface-panel/60 px-4 py-3" data-testid="storage-location-card">
                <p className="text-ui-xs text-zinc-500">Storage</p>
                <p className="text-ui-base text-zinc-300 mt-1" data-testid="storage-location-unknown">
                    Storage location unavailable — export a backup before assuming this journal is safe.
                </p>
            </div>
        );
    }
    if (!info) {
        return (
            <div className="rounded-bubble border border-hairline bg-surface-panel/60 px-4 py-3" data-testid="storage-location-card">
                <p className="text-ui-xs text-zinc-500">Storage</p>
                <p className="text-ui-base text-zinc-500 mt-1">Checking…</p>
            </div>
        );
    }

    const isElectron = typeof window !== 'undefined' && Boolean((window as unknown as { electronAPI?: unknown }).electronAPI);
    const where = formatStorageBackendLabel(info.storageType, isElectron);

    return (
        <div className="rounded-bubble border border-hairline bg-surface-panel/60 px-4 py-3" data-testid="storage-location-card">
            <p className="text-ui-xs text-zinc-500">Storage</p>
            <p className="text-ui-base text-zinc-200 mt-1" data-testid="storage-location-value">
                {where}
                <span className="text-zinc-500">
                    {isElectron ? '' : ` · ${info.platform}`} · {info.userCount} {info.userCount === 1 ? 'profile' : 'profiles'}
                </span>
            </p>
            {/* The stores that hold the most: files on desktop, localStorage on web. */}
            <p className="text-ui-dense text-zinc-400 mt-2" data-testid="store-backend">
                Chats &amp; notebook:{' '}
                <span className="text-zinc-200">
                    {backend === 'desktop-files'
                        ? `dedicated files${filesLocation ? ` — ${filesLocation}` : ''}`
                        : 'browser storage (shared ~5 MB budget)'}
                </span>
            </p>
            {backend === 'browser-storage' && (
                <p className="text-ui-xs text-zinc-400 mt-1">
                    This build keeps chats and the notebook in the browser's storage, which is capped and can be
                    cleared. The desktop build writes them to app files instead.
                </p>
            )}
            {storeFailure && (
                <p role="alert" className={`text-ui-xs ${toneClass('negative', 'softText')} mt-1`} data-testid="store-write-failure">
                    A write did not reach its store: “{storeFailure.key}” — {storeFailure.error}
                    {storeFailure.fellBack ? ' (kept in browser storage for now)' : ' (nothing was lost silently: export a backup)'}.
                </p>
            )}
            {evictable(info) && (
                <p className="text-ui-xs text-zinc-400 mt-1" data-testid="storage-location-warning">
                    Browser and WebView storage can be cleared by the system under disk pressure. Keep an exported backup.
                </p>
            )}
        </div>
    );
};

export default StorageLocationCard;
