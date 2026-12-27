/** Makes a backup when the desktop app closes, and warns when the automatic backups stop. */
import { useEffect, useRef } from 'react';
import type { BackupMetadata } from '../services/infrastructure/BackupService';

// A backup is due every 30 minutes. `createBackup` returns null when it fails, so nobody would notice otherwise. The
// warning comes after one missed round and isn't repeated often.
const BACKUP_CADENCE_MS = 30 * 60 * 1000;
const BACKUP_WATCHDOG_GRACE_MS = 10 * 60 * 1000;
const BACKUP_WATCHDOG_REPEAT_MS = 2 * 60 * 60 * 1000;
const BACKUP_WATCHDOG_EVERY_MS = 2 * 60 * 1000;

interface UseBackupSafetyArgs {
    activeUsername: string | null;
    /** The canonical active user, read at unload time (written during render). */
    activeUsernameRef: React.MutableRefObject<string | null>;
    toast: {
        error: (title: string, message?: string) => void;
    };
}

export function useBackupSafety({ activeUsername, activeUsernameRef, toast }: UseBackupSafetyArgs): void {
    // At most one every 10 minutes, so that quick restarts don't make many files.
    const lastExitBackupRef = useRef(0);
    useEffect(() => {
        const onBeforeUnload = () => {
            if (typeof window.electronAPI === 'undefined') return;
            if (Date.now() - lastExitBackupRef.current < 10 * 60 * 1000) return;
            lastExitBackupRef.current = Date.now();
            if (activeUsernameRef.current) {
                // This usually finishes while the window closes. If not, the automatic backups remain. A failure can
                // only go to the console here.
                void import('../services/infrastructure/BackupService').then(m => m.createBackup(activeUsernameRef.current ?? ''))
                    .then((metadata) => {
                        if (metadata) return;
                        console.error(
                            '[App] Exit backup FAILED — the last journal snapshot was NOT written. '
                            + 'The most recent auto-backup is the only copy on disk.',
                        );
                    })
                    .catch((err) => {
                        console.error(
                            '[App] Exit backup FAILED — the last journal snapshot was NOT written. '
                            + 'The most recent auto-backup is the only copy on disk.',
                            err,
                        );
                    });
            }
        };
        window.addEventListener('beforeunload', onBeforeUnload);
        return () => window.removeEventListener('beforeunload', onBeforeUnload);
    }, []);

    // Looks at the time of the newest backup and warns when it is too old. It never writes a backup itself.
    useEffect(() => {
        if (!activeUsername) return;
        let cancelled = false;
        // When the current grace window opened, and how long it is.
        let watchingSince = Date.now();
        let graceMs = BACKUP_CADENCE_MS + BACKUP_WATCHDOG_GRACE_MS;
        // The newest backup seen so far. Zero means "none yet".
        let newestBackupAt = 0;

        const check = async (): Promise<void> => {
            let backups: BackupMetadata[];
            try {
                backups = await (await import('../services/infrastructure/BackupService')).getBackups(activeUsername);
            } catch {
                return; // the backup store is unreadable — the watchdog is best-effort
            }
            if (cancelled) return;
            const newest = backups.reduce(
                (max, b) => Math.max(max, Date.parse(b.timestamp) || 0),
                0,
            );
            if (newest > newestBackupAt) {
                // A backup landed — the cadence is alive. Re-arm the window.
                newestBackupAt = newest;
                watchingSince = Date.now();
                graceMs = BACKUP_CADENCE_MS + BACKUP_WATCHDOG_GRACE_MS;
                return;
            }
            if (Date.now() - watchingSince < graceMs) return;
            // A whole round (plus slack) passed with nothing written.
            watchingSince = Date.now();
            graceMs = BACKUP_WATCHDOG_REPEAT_MS;
            toast.error(
                'Auto-backup has not run',
                'No new backup has been written for over 40 minutes, so the last snapshot on disk may be out of date. Open Settings → Data to back up now.',
            );
        };

        void check();
        const id = window.setInterval(() => { void check(); }, BACKUP_WATCHDOG_EVERY_MS);
        return () => { cancelled = true; window.clearInterval(id); };
    }, [activeUsername, toast]);
}
