import { useEffect, useRef } from 'react';
import { stripRemovedAppSettings } from '../services/infrastructure/legacySettings';

/**
 * What a profile switch, an app unmount and an upgrade leave behind, cleaned
 * in one place. Lifted out of `App` (O-105) unchanged.
 *
 * `initialUsername` seeds the previous-user ref, so a same-user boot is a
 * no-op.
 */
export function useProfileSwitchCleanup(activeUsername: string | null | undefined, initialUsername: string | null): void {
    // Track the previous active user in a ref mutated by this
    // effect itself. (A render-phase read of activeUsernameRef made
    // `previous` equal the NEW username right after a switch — the
    // cache-clear and backup-stop below never fired, so one user's cached
    // AI responses and 30-min backup scheduler leaked into the next user's
    // session. The ref initializes from the session user so a same-user boot
    // is a no-op.)
    const previousUsernameRef = useRef<string | null>(initialUsername);
    useEffect(() => {
        // Legacy migration: delete the AI response-cache IndexedDB left by
        // older builds. Analysis never reads or writes an AI response cache —
        // only tool/data caches (market data, kline, desk tools) remain.
        try { indexedDB.deleteDatabase('august-cache'); } catch { /* no-op */ }
    }, []);
    useEffect(() => {
        const previous = previousUsernameRef.current;
        const current = activeUsername ?? null;
        if (previous !== current) {
            // Stop the old user's backup scheduler; loadUserData starts
            // a fresh one for the new user.
            if (previous !== null) void import('../services/infrastructure/BackupService').then(m => m.stopAutoBackup());
            // No AI response cache exists to clear (removed). Only tool/data
            // caches remain, which are in-memory and never persist across
            // users or reloads.
        }
        previousUsernameRef.current = current;
    }, [activeUsername]);

    // Final cleanup — stop the auto-backup scheduler when the app unmounts.
    useEffect(() => {
        return () => {
            void import('../services/infrastructure/BackupService').then(m => m.stopAutoBackup());
        };
    }, []);

    // The lens/ensemble settings are gone; delete the keys an older build left
    // behind so no setting the app cannot explain survives the upgrade.
    useEffect(() => { void stripRemovedAppSettings(); }, []);
}
