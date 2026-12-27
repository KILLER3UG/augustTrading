import { useEffect, useRef } from 'react';
import { stripRemovedAppSettings } from '../services/infrastructure/legacySettings';

/**
 * Cleans up when the profile changes, when the app closes, and after an update. Starting with `initialUsername` is no
 * change.
 */
export function useProfileSwitchCleanup(activeUsername: string | null | undefined, initialUsername: string | null): void {
    // Set only in this effect. Set while drawing, it would already have the new name, and the old profile's backups
    // would go on running.
    const previousUsernameRef = useRef<string | null>(initialUsername);
    useEffect(() => {
        // Older versions stored answers of models in this database. It isn't used any more.
        try { indexedDB.deleteDatabase('august-cache'); } catch { /* no-op */ }
    }, []);
    useEffect(() => {
        const previous = previousUsernameRef.current;
        const current = activeUsername ?? null;
        if (previous !== current) {
            // Stop the old user's backup scheduler; loadUserData starts
            // a fresh one for the new user.
            if (previous !== null) void import('../services/infrastructure/BackupService').then(m => m.stopAutoBackup());
            // Nothing else to clear; the other caches are in memory only.
        }
        previousUsernameRef.current = current;
    }, [activeUsername]);

    // Final cleanup — stop the auto-backup scheduler when the app unmounts.
    useEffect(() => {
        return () => {
            void import('../services/infrastructure/BackupService').then(m => m.stopAutoBackup());
        };
    }, []);

    // Removes settings that no longer exist.
    useEffect(() => { void stripRemovedAppSettings(); }, []);
}
