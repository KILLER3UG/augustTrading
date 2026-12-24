/**
 * A stored paper account that could not be trusted: the raw bytes are kept under
 * their own key, and the trader is told.
 */

import { getAllKeysMatching, removePreference, setPreference } from '../infrastructure/PreferencesService';

/** Distinct key for a preserved, untrusted raw payload. Never overwritten by
 *  the live account key, so a corrupt blob cannot be silently erased. */
const CORRUPT_KEY_PREFIX = 'paper_account_corrupt_v1_';

/** The most recent corruption the loader refused, or null. Mirrors
 *  `MemoryFilesService.getNotebookWriteFailure()`: a sticky, user-visible
 *  surface for bytes that were NOT trusted. The UI must render this. */
export interface PaperCorruptionWarning {
    atMs: number;
    username: string;
    key: string;
    reason: string;
    bytes: number;
}
let corruptionWarning: PaperCorruptionWarning | null = null;
/** The bytes last flagged. They are re-read until the next write; once is enough. */
let flaggedBytes: string | null = null;
export const getPaperCorruptionWarning = (): PaperCorruptionWarning | null => corruptionWarning;
export const resetPaperCorruptionWarning = (): void => { corruptionWarning = null; flaggedBytes = null; };

export const flagCorrupt = async (raw: string, username: string, sourceKey: string, reason: string): Promise<void> => {
    if (sourceKey + raw === flaggedBytes) return;
    flaggedBytes = sourceKey + raw;
    corruptionWarning = { atMs: Date.now(), username, key: sourceKey, reason, bytes: raw.length };
    console.error(`[PaperBroker] stored account for "${username}" was NOT trusted (${reason}); `
        + 'a fresh account is in memory and the raw bytes are quarantined.');
    try {
        const key = `${CORRUPT_KEY_PREFIX}${username}_${Date.now()}`;
        await setPreference(key, JSON.stringify({
            capturedAt: new Date().toISOString(),
            sourceKey,
            reason,
            raw,
        }));
        // A repaired account is re-read until the next write; cap the
        // sidecars so the warning never becomes an unbounded store leak.
        const keys = (await getAllKeysMatching(`${CORRUPT_KEY_PREFIX}${username}_`))
            .sort();
        for (const old of keys.slice(0, Math.max(0, keys.length - 5))) {
            await removePreference(old).catch(() => { /* best-effort */ });
        }
    } catch (e) {
        // A sidecar is a second chance, never a reason to break boot.
        flaggedBytes = null; // the next read tries again
        console.warn('[PaperBroker] Could not preserve a corrupt paper account sidecar:', e);
    }
};
