/** The three saved records about the models, each kept in memory after the first read. */

import { devLog } from '../../../utils/devLog';
import { PREF_KEYS, getPreferenceObject, setPreferenceObject } from '../../infrastructure/PreferencesService';
import type { AllModelPerformances, ConfidenceCalibrationData, RollingWindowData } from './types';

const CONFIDENCE_CALIBRATION_STORAGE_KEY = 'model_confidence_calibration';

interface CachedRecordOptions<T> {
    key: string;
    empty: () => T;
    /** For the warning when a save fails. */
    label: string;
    beforeRead?: () => void;
}

const createCachedRecord = <T>({ key, empty, label, beforeRead }: CachedRecordOptions<T>) => {
    let cache: T | null = null;
    return {
        fetchSaved: async (): Promise<T | null> => {
            beforeRead?.();
            return getPreferenceObject<T>(key);
        },
        /** Changes only the copy in memory. */
        setCached: (value: T | null): void => { cache = value; },
        /** Before the async load has run, this can read only localStorage. */
        load: (): T => {
            if (cache) return cache;
            beforeRead?.();
            try {
                const stored = localStorage.getItem(key);
                if (stored) {
                    cache = JSON.parse(stored) as T;
                    return cache;
                }
            } catch { /* unreadable: start empty */ }
            cache = empty();
            return cache;
        },
        /** Does not wait for the save. */
        save: (value: T): void => {
            cache = value;
            setPreferenceObject(key, value).catch(e =>
                console.warn(`[ModelPerformance] Failed to save ${label}:`, e)
            );
        },
    };
};

/** The data was once saved under a key that another feature uses too. Moves it to its own key when it is ours. */
const migrateLegacyCalibrationKey = (): void => {
    try {
        if (localStorage.getItem(CONFIDENCE_CALIBRATION_STORAGE_KEY)) return;
        const legacy = localStorage.getItem(PREF_KEYS.CONFIDENCE_CALIBRATION);
        if (!legacy) return;
        const parsed = JSON.parse(legacy) as { providers?: unknown };
        if (parsed && typeof parsed === 'object' && parsed.providers) {
            localStorage.setItem(CONFIDENCE_CALIBRATION_STORAGE_KEY, legacy);
            localStorage.removeItem(PREF_KEYS.CONFIDENCE_CALIBRATION);
        }
    } catch { /* best effort */ }
};

const now = (): string => new Date().toISOString();

const performance = createCachedRecord<AllModelPerformances>({
    key: PREF_KEYS.MODEL_PERFORMANCE_DATA,
    empty: () => ({}),
    label: 'data',
});
const rollingWindow = createCachedRecord<RollingWindowData>({
    key: PREF_KEYS.ROLLING_WINDOW_DATA,
    empty: () => ({ entries: [], lastUpdated: now() }),
    label: 'rolling window',
});
const calibration = createCachedRecord<ConfidenceCalibrationData>({
    key: CONFIDENCE_CALIBRATION_STORAGE_KEY,
    empty: () => ({ providers: {}, lastUpdated: now() }),
    label: 'confidence calibration',
    beforeRead: migrateLegacyCalibrationKey,
});

export const loadPerformanceData = performance.load;
export const savePerformanceData = performance.save;
export const loadRollingWindowData = rollingWindow.load;
export const saveRollingWindowData = rollingWindow.save;
export const loadCalibrationData = calibration.load;
export const saveCalibrationData = calibration.save;
export const cacheCalibrationData = calibration.setCached;

let isInitialized = false;

/** Load all three records. On the desktop they are in files, which only an async read can reach. */
export const initModelPerformanceService = async (): Promise<void> => {
    if (isInitialized) return;
    try {
        const [perf, rolling, conf] = await Promise.all([
            performance.fetchSaved(), rollingWindow.fetchSaved(), calibration.fetchSaved(),
        ]);
        performance.setCached(perf);
        rollingWindow.setCached(rolling);
        calibration.setCached(conf);
        isInitialized = true;
        devLog('[ModelPerformance] Service initialized with cached data');
    } catch (e) {
        console.error('[ModelPerformance] Cached init failed:', e);
    }
};
