import { useEffect, useState } from 'react';
import type { useAnalysisPipeline } from './useAnalysisPipeline';
import { offlineQueue } from '../services/infrastructure/OfflineQueueService';
import { devLog } from '../utils/devLog';
import { isRecord } from '../utils/isRecord';

/** Turns a stored image back into a file, so that it can be sent again. */
const dataUrlToFile = (dataUrl: string, filename: string): File => {
    const commaIdx = dataUrl.indexOf(',');
    const meta = commaIdx >= 0 ? dataUrl.slice(0, commaIdx) : '';
    const mime = meta.match(/data:(.*?);/)?.[1] || 'image/png';
    const b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
    const byteString = atob(b64);
    const bytes = new Uint8Array(byteString.length);
    for (let i = 0; i < byteString.length; i++) bytes[i] = byteString.charCodeAt(i);
    return new File([bytes], filename, { type: mime });
};

/**
 * Offline Queue: replay queued analyses when the app comes back online.
 * Lifted out of `App` (O-105) unchanged.
 */
export function useOfflineQueueReplay(
    isOnline: boolean,
    wasOffline: boolean,
    handleSendMessage: ReturnType<typeof useAnalysisPipeline>['handleSendMessage'],
): void {
    // Only the setter is used; the count isn't shown.
    const [, setPendingQueueCount] = useState<number>(0);

    useEffect(() => {
        const updateQueueCount = async () => {
            try {
                const count = await offlineQueue.getCount();
                setPendingQueueCount(count);
            } catch (e) {
                console.error('[OfflineQueue] Failed to get queue count:', e);
            }
        };

        // Load initial queue count
        updateQueueCount();

        // When coming back online, process the queue
        if (wasOffline && isOnline) {
            devLog('[OfflineQueue] Back online, processing queued requests...');
            offlineQueue.process({
                onAnalysis: async (payload) => {
                    // Sends a waiting analysis with its images. Wait for its end, because the queue removes it after
                    // this. `ok: false` means it failed, so throw; then the queue tries again later instead of losing
                    // it.
                    const queued = isRecord(payload) ? payload : {};
                    const urls = Array.isArray(queued.images)
                        ? queued.images.filter((url): url is string => typeof url === 'string')
                        : [];
                    const images = urls.map((url, i) => ({
                        file: dataUrlToFile(url, `chart-${i + 1}.png`),
                        dataURL: url,
                        isLoading: false,
                    }));
                    const outcome = await handleSendMessage(typeof queued.prompt === 'string' ? queued.prompt : '', images);
                    if (outcome && outcome.ok === false) {
                        throw new Error('Queued analysis replay failed — deferring to the retry/backoff path.');
                    }
                },
                onItemProcessed: () => updateQueueCount(),
                onQueueEmpty: () => setPendingQueueCount(0)
            });
        }
    }, [isOnline, wasOffline, handleSendMessage]);
}
