/** How often each confidence level proved right, for the active trader. Kept in a file, or in the preferences where files fail. */

import { ConfidenceCalibration, GranularCalibrationEntry } from '../../types';
import { initializeCalibration, updateGranularCalibration } from '../validation/calibrationStore';
import { getPreferenceObject, setPreferenceObject } from '../infrastructure/PreferencesService';
import { devLog } from '../../utils/devLog';

/** The preference from before each trader had their own. */
const SHARED_PREF_KEY = 'global_learning_state';

const isMissingFile = (error: unknown): boolean => {
    const thrown = error as { message?: string; code?: unknown } | null | undefined;
    return Boolean(thrown?.message?.includes('does not exist')) || thrown?.code === 'ENOENT';
};

const readFile = async (path: string): Promise<ConfidenceCalibration | null> => {
    try {
        const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
        const { data } = await Filesystem.readFile({ path, directory: Directory.Data, encoding: Encoding.UTF8 });
        return data ? JSON.parse(typeof data === 'string' ? data : JSON.stringify(data)) : null;
    } catch (error) {
        if (!isMissingFile(error)) {
            console.warn('[GlobalLearningService] Filesystem load failed (web?), falling back to Preferences:', error);
        }
        return null;
    }
};

class GlobalLearningService {
    private calibration: ConfidenceCalibration = initializeCalibration();
    private activeUser: string | null = null;
    /** True only after a load that worked. Until then nothing is saved, or an empty record would replace the real one. */
    private isLoaded = false;
    /** Goes up with each change of trader, so that a load that began before it does not count as loaded. */
    private generation = 0;
    /** The load that is running, so that two callers share it. */
    private loading: { generation: number; done: Promise<void> } | null = null;

    private get stateFile(): string {
        return this.activeUser ? `learning_state_${this.activeUser}.json` : 'learning_state.json';
    }

    private get prefKey(): string {
        return this.activeUser ? `${SHARED_PREF_KEY}_${this.activeUser}` : SHARED_PREF_KEY;
    }

    /** Loads the saved record once. After a failed load, the next call tries again. */
    private initialize(): Promise<void> {
        if (this.isLoaded) return Promise.resolve();
        if (this.loading?.generation === this.generation) return this.loading.done;
        const generation = this.generation;
        const loading = { generation, done: this.loadOnce(generation) };
        this.loading = loading;
        void loading.done.finally(() => {
            if (this.loading === loading) this.loading = null;
        });
        return loading.done;
    }

    private async loadOnce(generation: number): Promise<void> {
        try {
            await this.load();
            if (this.generation !== generation) return;
            this.isLoaded = true;
            devLog('[GlobalLearningService] Initialized and loaded state.');
        } catch (error) {
            console.error('[GlobalLearningService] Failed to initialize:', error);
        }
    }

    public async setActiveUser(username: string | null): Promise<void> {
        this.activeUser = username;
        this.isLoaded = false;
        this.generation += 1;
        await this.initialize();
    }

    public getCalibration(): ConfidenceCalibration {
        return this.calibration;
    }

    /** Adds a trade with a result and saves. It drops the entry when the record cannot be loaded: one lost entry is better
     *  than a lost record. */
    public async updateCalibration(entry: GranularCalibrationEntry): Promise<void> {
        await this.initialize();
        if (!this.isLoaded) {
            console.error(
                '[GlobalLearningService] Calibration state not loaded (load failed) — ' +
                'refusing to persist an update onto the empty baseline.'
            );
            return;
        }
        this.calibration = updateGranularCalibration(this.calibration, entry);
        await this.save();
    }

    private async save(): Promise<void> {
        const data = JSON.stringify(this.calibration, null, 2);
        // Read before the import: a change of trader during it must not redirect this save.
        const path = this.stateFile;
        try {
            const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
            await Filesystem.writeFile({ path, data, directory: Directory.Data, encoding: Encoding.UTF8 });
            return;
        } catch (error) {
            console.warn('[GlobalLearningService] Filesystem save failed (web?), falling back to Preferences:', error);
        }
        try {
            await setPreferenceObject(this.prefKey, this.calibration);
        } catch (e) {
            console.error('[GlobalLearningService] Preferences fallback save failed:', e);
        }
    }

    /** Throws when nothing was found and a read of the preferences failed, because a saved record may still be there. */
    private async load(): Promise<void> {
        let saved = await readFile(this.stateFile);
        let readFailed = false;
        if (!saved) {
            try {
                saved = await getPreferenceObject<ConfidenceCalibration>(this.prefKey);
            } catch (e) {
                readFailed = true;
                console.warn('[GlobalLearningService] Preferences load failed:', e);
            }
        }
        if (!saved && this.activeUser) {
            try {
                saved = await this.copySharedRecord();
            } catch (e) {
                readFailed = true;
                console.warn('[GlobalLearningService] Legacy calibration fallback failed:', e);
            }
        }
        if (saved) {
            this.calibration = saved;
            devLog('[GlobalLearningService] State loaded successfully.');
        } else if (readFailed) {
            throw new Error('[GlobalLearningService] Calibration storage unreadable — state not loaded');
        }
    }

    /** A trader without a record of their own starts from the one that all traders shared before. */
    private async copySharedRecord(): Promise<ConfidenceCalibration | null> {
        const shared = await getPreferenceObject<ConfidenceCalibration>(SHARED_PREF_KEY);
        if (shared) {
            await setPreferenceObject(this.prefKey, shared).catch(e =>
                console.warn('[GlobalLearningService] Legacy calibration copy failed:', e));
        }
        return shared;
    }
}

export default new GlobalLearningService();
