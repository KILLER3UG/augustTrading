import { useEffect, useState } from 'react';
import type { useAnalysisPipeline } from './useAnalysisPipeline';
import { offlineQueue } from '../services/infrastructure/OfflineQueueService';
import { devLog } from '../utils/devLog';
import { isRecord } from '../utils/isRecord';

/**
 * Rebuilds a File from a data URL so persisted chart images can be
 * re-dispatched through the vision pipeline (F4 re-run).
 */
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
    // The queue's count lost its last reader with the content bar (1.3.1);
    // the setter stays — the offline queue still reports its drain.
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
                    // Re-dispatch queued analyses with their original charts
                    // (dataURLs persisted at enqueue time). AWAIT the run's
                    // promise: processQueue awaits this callback before it
                    // removes the item, so the queued analysis is only
                    // dropped once the pipeline run actually ENDS — previously
                    // the fire-and-forget call resolved at the first internal
                    // await and the item vanished the moment a run merely
                    // STARTED (audit §2.3).
                    //
                    // Resolving is NOT the same as succeeding. handleSendMessage
                    // catches a failing analysis internally (error bubble / rate
                    // / quota) and resolves with { ok:false }; a bare await
                    // would still dequeue that dead run. Throw on ok:false so
                    // the existing retryCount / exponential-backoff / MAX_RETRIES
                    // path applies instead of silently losing the work.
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
