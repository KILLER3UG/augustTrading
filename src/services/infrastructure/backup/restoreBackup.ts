import { isValidUserProfile } from '../../../utils/profileUtils';
import { overwriteUserProfile } from '../dbService';
import { backupStore } from './backupStore';
import { createBackup } from './createBackup';

export interface RestoreResult {
    success: boolean;
    error?: string;
    username?: string;
    message?: string;
    /** Settings in the backup that this version doesn't restore. */
    skippedPreferenceKeys?: string[];
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const parseProfile = (json: string): unknown => {
    try {
        return JSON.parse(json);
    } catch {
        throw new Error('Backup file is corrupted (invalid JSON)');
    }
};

/** Returns the settings it skipped. Throws when one could not be written. */
const restorePreferences = async (json: string): Promise<string[]> => {
    const preferences = JSON.parse(json);
    if (!preferences || typeof preferences !== 'object') return [];
    const { importPreferencesData } = await import('../ExportService');
    const { failedKeys, skippedKeys } = await importPreferencesData(preferences);
    if (failedKeys.length > 0) {
        throw new Error(`${failedKeys.length} preference key(s) could not be written: ${failedKeys.join(', ')}`);
    }
    return skippedKeys;
};

const restore = async (id: string): Promise<RestoreResult> => {
    const backup = await backupStore().read(id);
    if (!backup) throw new Error('Backup not found');
    const profile = parseProfile(backup.profile);
    if (!isValidUserProfile(profile)) throw new Error('Backup contains an invalid profile');

    // Null is fine: there may be no profile yet.
    const safety = await createBackup(profile.username);
    const safetyNote = safety
        ? ` A pre-restore safety backup (${safety.id}) was created and can be restored from Settings → Backups.`
        : ' No pre-restore safety backup was available.';
    const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
        try {
            return await run();
        } catch (error) {
            throw new Error(`Restore failed at the "${name}" step: ${messageOf(error)}.${safetyNote}`, { cause: error });
        }
    };

    await step('profile', () => overwriteUserProfile(profile));
    // An error here fails the restore, so that a new profile with old settings is never called a success.
    const skipped = backup.preferences ? await step('preferences', () => restorePreferences(backup.preferences!)) : [];
    return {
        success: true,
        username: profile.username,
        message: skipped.length > 0
            ? `Restore succeeded, but ${skipped.length} backup key(s) are not on this build's restore allow-list and were skipped: ${skipped.join(', ')}.`
            : undefined,
        skippedPreferenceKeys: skipped,
    };
};

/**
 * Puts a backup in place of the profile it belongs to. What isn't in the backup is deleted, so the current state is
 * saved as a backup first.
 */
export const restoreBackup = async (id: string): Promise<RestoreResult> => {
    try {
        return await restore(id);
    } catch (error) {
        console.error('[BackupService] Restore failed:', error);
        return { success: false, error: messageOf(error) };
    }
};
