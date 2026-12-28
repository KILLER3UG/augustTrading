import { devLog } from '../../../utils/devLog';
import { getUserProfile } from '../dbService';
import { safeName, type BackupMetadata } from './backup';
import { backupStore } from './backupStore';
import { selectBackupsToDelete } from './retention';

/** Newest first. Empty when they can't be read. */
export const getBackups = async (username: string): Promise<BackupMetadata[]> => {
    try {
        const backups = await backupStore().list(username);
        return backups.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
    } catch (error) {
        console.error('[BackupService] Failed to get backups:', error);
        return [];
    }
};

/** False when it failed. */
export const deleteBackup = async (id: string): Promise<boolean> => {
    try {
        await backupStore().remove(id);
        devLog(`[BackupService] Deleted backup ${id}`);
        return true;
    } catch (error) {
        console.error('[BackupService] Failed to delete backup:', error);
        return false;
    }
};

/** Saves the profile and all settings, and deletes backups that are no longer needed. Null when it failed. */
export const createBackup = async (username: string): Promise<BackupMetadata | null> => {
    try {
        const profile = await getUserProfile(username);
        if (!profile) {
            console.warn('[BackupService] No profile found for', username);
            return null;
        }
        const { exportPreferencesData } = await import('../ExportService');
        const preferences = await exportPreferencesData();
        const notices = Array.isArray(preferences._backup_notices) ? preferences._backup_notices.map(String) : [];
        const profileJson = JSON.stringify(profile);
        const metadata: BackupMetadata = {
            id: `backup-${safeName(username)}-${Date.now()}`,
            username,
            timestamp: new Date().toISOString(),
            version: 1,
            sizeBytes: new Blob([profileJson]).size,
            conversationCount: profile.conversations?.length || 0,
            tradeCount: profile.tradeLog?.length || 0,
            ...(notices.length ? { notices } : {}),
        };
        await backupStore().add({ ...metadata, profile: profileJson, preferences: JSON.stringify(preferences) });
        for (const id of selectBackupsToDelete(await getBackups(username))) await deleteBackup(id);
        devLog(`[BackupService] Created backup ${metadata.id} (${(metadata.sizeBytes / 1024).toFixed(1)}KB)`);
        return metadata;
    } catch (error) {
        console.error('[BackupService] Failed to create backup:', error);
        return null;
    }
};
