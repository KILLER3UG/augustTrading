/** Backups of a profile and its settings: made by hand or every 30 minutes, restored, exported and imported. */

import { devLog } from '../../utils/devLog';
import { phtDayKey } from '../../utils/timezone';
import { backupStore } from './backup/backupStore';
import { createBackup } from './backup/createBackup';

export type { BackupMetadata } from './backup/backup';
export { createBackup, deleteBackup, getBackups } from './backup/createBackup';
export { importBackupFromText } from './backup/importBackup';
export { restoreBackup } from './backup/restoreBackup';

const AUTO_BACKUP_INTERVAL_MS = 30 * 60 * 1000;

let autoBackupTimer: ReturnType<typeof setInterval> | null = null;

export const stopAutoBackup = (): void => {
    if (!autoBackupTimer) return;
    clearInterval(autoBackupTimer);
    autoBackupTimer = null;
    devLog('[BackupService] Stopped auto-backup');
};

export const startAutoBackup = (username: string): void => {
    stopAutoBackup();
    devLog(`[BackupService] Starting auto-backup for ${username}`);
    autoBackupTimer = setInterval(() => void createBackup(username), AUTO_BACKUP_INTERVAL_MS);
};

/** Downloads one file with the profile and, inside `_preferencesBackup`, the settings. */
export const exportBackupToFile = async (id: string): Promise<void> => {
    const backup = await backupStore().read(id);
    if (!backup) throw new Error('Backup not found');
    const file = {
        ...JSON.parse(backup.profile),
        _backupExportedAt: new Date().toISOString(),
        ...(backup.preferences ? { _preferencesBackup: JSON.parse(backup.preferences) } : {}),
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `august_backup_${backup.username}_${phtDayKey(Date.parse(backup.timestamp))}.json`;
    link.click();
    URL.revokeObjectURL(url);
};
