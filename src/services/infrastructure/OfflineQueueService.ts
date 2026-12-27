/**
 * Keeps requests that failed without internet and sends them later. They survive a restart (IndexedDB). Each one
 * belongs to a trader and is only sent while that trader is active.
 */

import { getActiveUsername } from '../../utils/activeUser';
import { devLog } from '../../utils/devLog';

const DB_NAME = 'august_offline_queue';
const DB_VERSION = 2; // Bumped for lastAttempt field
const STORE_NAME = 'queued_requests';

// Exponential backoff configuration
const BASE_DELAY_MS = 5000; // 5 seconds base delay
const MAX_RETRIES = 5;
const MAX_DELAY_MS = 300000; // 5 minutes max

interface QueuedRequest {
    id: string;
    type: 'analysis' | 'summary' | 'strategySearch';
    /** Read back from storage, so untrusted: each handler narrows its own payload. */
    payload: unknown;
    /** The trader. Older entries have none and count for whoever is active. */
    username?: string;
    createdAt: string;
    retryCount: number;
    lastAttempt?: string; // ISO timestamp of last retry attempt
}

let db: IDBDatabase | null = null;

/** The profile whose items processQueue may replay. */
let activeUser: string = getActiveUsername();

/** Sets the active trader. The entries of others wait. */
export const setActiveUser = (username: string): void => {
    activeUser = username;
};

const getActiveUser = (): string => activeUser;

/**
 * Initialize the IndexedDB database
 */
const initDB = (): Promise<IDBDatabase> => {
    return new Promise((resolve, reject) => {
        if (db) {
            resolve(db);
            return;
        }

        const request = indexedDB.open(DB_NAME, DB_VERSION);

        request.onerror = () => {
            console.error('[OfflineQueue] Failed to open database');
            reject(request.error);
        };

        request.onsuccess = () => {
            db = request.result;
            resolve(db);
        };

        request.onupgradeneeded = (event) => {
            const database = (event.target as IDBOpenDBRequest).result;
            if (!database.objectStoreNames.contains(STORE_NAME)) {
                database.createObjectStore(STORE_NAME, { keyPath: 'id' });
            }
        };
    });
};

/** Runs one request on the database. `onSuccess` is for callers that need the stored value. */
const runStoreRequest = async <T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest<T>,
    onSuccess?: (result: T, store: IDBObjectStore) => void,
): Promise<T> => {
    const database = await initDB();
    return new Promise((resolve, reject) => {
        const transaction = database.transaction([STORE_NAME], mode);
        const store = transaction.objectStore(STORE_NAME);
        const request = operation(store);

        request.onsuccess = () => {
            onSuccess?.(request.result, store);
            resolve(request.result);
        };
        request.onerror = () => reject(request.error);
    });
};

/** Adds an entry for the given or the active trader. */
const addToQueue = async (
    request: Omit<QueuedRequest, 'id' | 'createdAt' | 'retryCount' | 'username'> & { username?: string },
): Promise<string> => {
    const id = `queue-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    const queuedRequest: QueuedRequest = {
        ...request,
        id,
        username: request.username ?? activeUser,
        createdAt: new Date().toISOString(),
        retryCount: 0
    };

    await runStoreRequest('readwrite', store => store.add(queuedRequest));
    devLog(`[OfflineQueue] Added request ${id} to queue`);
    return id;
};

/**
 * Get all queued requests
 */
const getAllQueued = async (): Promise<QueuedRequest[]> => {
    return runStoreRequest('readonly', store => store.getAll());
};

/** The number of entries, for one trader if given. */
const getQueueCount = async (username?: string): Promise<number> => {
    const items = await runStoreRequest<QueuedRequest[]>('readonly', store => store.getAll());
    return username ? items.filter(i => i.username === username).length : items.length;
};

/**
 * Remove a request from the queue
 */
const removeFromQueue = async (id: string): Promise<void> => {
    await runStoreRequest('readwrite', store => store.delete(id));
    devLog(`[OfflineQueue] Removed request ${id} from queue`);
};

/**
 * Update retry count for a queued request
 */
const updateRetryCount = async (id: string): Promise<void> => {
    await runStoreRequest('readwrite', store => store.get(id), (result, store) => {
        const item = result as QueuedRequest;
        if (item) {
            item.retryCount++;
            item.lastAttempt = new Date().toISOString(); // Track when we last tried
            store.put(item);
        }
    });
};

/**
 * Clear all queued requests
 */
const clearQueue = async (): Promise<void> => {
    await runStoreRequest('readwrite', store => store.clear());
    devLog('[OfflineQueue] Queue cleared');
};

/** Removes one trader's entries, for deleting a profile. Entries without a name stay. */
export const clearQueueForUser = async (username: string): Promise<number> => {
    const items = await getAllQueued();
    let removed = 0;
    for (const item of items) {
        if (item.username === username) {
            await removeFromQueue(item.id);
            removed++;
        }
    }
    devLog(`[OfflineQueue] Cleared ${removed} queued item(s) for ${username}`);
    return removed;
};

interface QueueProcessingHandlers {
    onAnalysis?: (payload: unknown) => Promise<void>;
    onSummary?: (payload: unknown) => Promise<void>;
    onStrategySearch?: (payload: unknown) => Promise<void>;
    onItemProcessed?: (id: string, success: boolean) => void;
    onQueueEmpty?: () => void;
}

/** True while entries are being sent. A second call at the same time returns zeros, or everything would be sent twice. */
let processingInFlight = false;

/**
 * Process all queued requests
 * Removes successfully processed items from the queue
 */
/**
 * Calculate exponential backoff delay for a given retry count
 * Formula: BASE_DELAY * 2^retryCount (capped at MAX_DELAY)
 */
const calculateBackoffDelay = (retryCount: number): number => {
    const delay = BASE_DELAY_MS * Math.pow(2, retryCount);
    return Math.min(delay, MAX_DELAY_MS);
};

/**
 * Check if enough time has passed since the last attempt (respects backoff)
 */
const isReadyForRetry = (item: QueuedRequest): boolean => {
    if (!item.lastAttempt || item.retryCount === 0) return true;

    const lastAttemptTime = new Date(item.lastAttempt).getTime();
    const requiredDelay = calculateBackoffDelay(item.retryCount - 1);
    const elapsed = Date.now() - lastAttemptTime;

    return elapsed >= requiredDelay;
};

export const processQueue = async (handlers: QueueProcessingHandlers): Promise<{ processed: number; failed: number; skipped: number }> => {
    if (processingInFlight) {
        devLog('[OfflineQueue] processQueue already running — reentrant call skipped');
        return { processed: 0, failed: 0, skipped: 0 };
    }
    processingInFlight = true;
    try {
        const items = await getAllQueued();
        let processed = 0;
        let failed = 0;
        let skipped = 0;

        devLog(`[OfflineQueue] Processing ${items.length} queued items...`);

        for (const item of items) {
            // Never send another trader's entry: it would use the wrong provider, trades and chat.
            if (item.username && item.username !== activeUser) {
                devLog(`[OfflineQueue] Skipping ${item.id} - belongs to another profile`);
                skipped++;
                continue;
            }
            // Check if item is ready for retry (exponential backoff)
            if (!isReadyForRetry(item)) {
                const nextRetryIn = calculateBackoffDelay(item.retryCount - 1) - (Date.now() - new Date(item.lastAttempt!).getTime());
                devLog(`[OfflineQueue] Skipping ${item.id} - retry in ${Math.ceil(nextRetryIn / 1000)}s (attempt ${item.retryCount})`);
                skipped++;
                continue;
            }

            try {
                switch (item.type) {
                    case 'analysis':
                        await handlers.onAnalysis?.(item.payload);
                        break;
                    case 'summary':
                        await handlers.onSummary?.(item.payload);
                        break;
                    case 'strategySearch':
                        await handlers.onStrategySearch?.(item.payload);
                        break;
                }

                await removeFromQueue(item.id);
                processed++;
                handlers.onItemProcessed?.(item.id, true);
            } catch (error) {
                console.error(`[OfflineQueue] Failed to process ${item.id}:`, error);
                await updateRetryCount(item.id);
                failed++;
                handlers.onItemProcessed?.(item.id, false);

                // Remove if too many retries (with exponential backoff, use higher limit)
                if (item.retryCount >= MAX_RETRIES) {
                    await removeFromQueue(item.id);
                    devLog(`[OfflineQueue] Removed ${item.id} after ${MAX_RETRIES} retries`);
                } else {
                    const nextDelay = calculateBackoffDelay(item.retryCount);
                    devLog(`[OfflineQueue] Will retry ${item.id} in ${nextDelay / 1000}s`);
                }
            }
        }

        if (processed > 0 || (failed === 0 && skipped === 0)) {
            handlers.onQueueEmpty?.();
        }

        devLog(`[OfflineQueue] Processed: ${processed}, Failed: ${failed}, Skipped: ${skipped}`);
        return { processed, failed, skipped };
    } finally {
        processingInFlight = false;
    }
};

// Export as a namespace for convenience
export const offlineQueue = {
    add: addToQueue,
    getAll: getAllQueued,
    getCount: getQueueCount,
    remove: removeFromQueue,
    clear: clearQueue,
    clearForUser: clearQueueForUser,
    setActiveUser,
    getActiveUser,
    process: processQueue
};

export default offlineQueue;
