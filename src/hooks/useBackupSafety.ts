/**
 * useBackupSafety — the two backup guards that belong to the session, not to a
 * surface: the best-effort snapshot when the desktop app closes, and the
 * freshness watchdog that says so out loud when the cadence stops.
 *
 * Both were lifted out of App.tsx unchanged. The watchdog's numbers are
 * documented below; the exit backup is throttled so quick relaunches do not
 * churn backup files.
 */
import { useEffect, useRef } from 'react';
import type { BackupMetadata } from '../services/infrastructure/BackupService';

// ─── Backup freshness watchdog ───────────────────────────────────────────────
// `createBackup` catches its own error and returns NULL (BackupService.ts:223-226),
// so a caller's `.catch()` never even fires — a failed backup was invisible.
// The 30-minute scheduler ignores that null too, so the trader's "I have a
// backup every 30 minutes" belief could be wrong for as long as the app ran.
//
// These are the watchdog's own numbers. The cadence is BackupService's
// AUTO_BACKUP_INTERVAL_MS (30 minutes); the grace is one extra round, so a
// single slow write is not an alarm; the repeat is long, because a broken
// cadence does not need re-announcing every 40 minutes.
const BACKUP_CADENCE_MS = 30 * 60 * 1000;
const BACKUP_WATCHDOG_GRACE_MS = 10 * 60 * 1000;
const BACKUP_WATCHDOG_REPEAT_MS = 2 * 60 * 60 * 1000;
const BACKUP_WATCHDOG_EVERY_MS = 2 * 60 * 1000;

export interface UseBackupSafetyArgs {
    activeUsername: string | null;
    /** The canonical active user, read at unload time (written during render). */
    activeUsernameRef: React.MutableRefObject<string | null>;
    toast: {
        error: (title: string, message?: string) => void;
    };
}

export function useBackupSafety({ activeUsername, activeUsernameRef, toast }: UseBackupSafetyArgs): void {
    // F6: best-effort backup when the desktop app closes — the unload flush
    // protects the DB, but a fresh snapshot guards against IndexedDB
    // eviction/corruption between the 30-minute auto-backups. Throttled to
    // once per 10 minutes so quick relaunches don't churn backup files.
    const lastExitBackupRef = useRef(0);
    useEffect(() => {
        const onBeforeUnload = () => {
            if (typeof window.electronAPI === 'undefined') return;
            if (Date.now() - lastExitBackupRef.current < 10 * 60 * 1000) return;
            lastExitBackupRef.current = Date.now();
            if (activeUsernameRef.current) {
                // Best-effort: IndexedDB transactions started in beforeunload
                // usually complete in Chromium, and a failed write is
                // non-fatal — the 30-minute auto-backup is the real safety
                // net. But it is NOT silent: `createBackup` swallows its own
                // error and resolves to null, so the null IS the failure
                // signal and it used to be dropped on the floor here.
                // The window is closing, so a toast is not an option — the
                // console is the signal, and it names what was lost.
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

    // ── Backup freshness watchdog ───────────────────────────────────────────
    // A failed backup used to produce NO signal at all: `createBackup` returns
    // null on failure and the 30-minute scheduler ignores that null, so the
    // trader believed they had a backup cadence and learned the truth only
    // when they needed a restore. This watches the one signal the backup
    // store already publishes — the newest backup's timestamp — and says so
    // out loud when the cadence stops.
    //
    // It NEVER writes anything: it is a watchdog, not a backup, so it cannot
    // double the cadence or change what lands on disk.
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
