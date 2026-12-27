/** Keeps the original text of a paper account that could not be fully read, and warns the trader. */

import { getAllKeysMatching, removePreference, setPreference } from '../infrastructure/PreferencesService';

/** Apart from the live account's key, so the next save cannot overwrite the damaged copy. */
const CORRUPT_KEY_PREFIX = 'paper_account_corrupt_v1_';

/** The last problem found. It stays until reset, because Settings has to show it. */
export interface PaperCorruptionWarning {
    atMs: number;
    username: string;
    key: string;
    reason: string;
    bytes: number;
}
let corruptionWarning: PaperCorruptionWarning | null = null;
/** The text last reported. It is read again until the next save, and one report is enough. */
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
        // Keep the newest five, so the copies do not pile up.
        const keys = (await getAllKeysMatching(`${CORRUPT_KEY_PREFIX}${username}_`))
            .sort();
        for (const old of keys.slice(0, Math.max(0, keys.length - 5))) {
            await removePreference(old).catch(() => { /* best-effort */ });
        }
    } catch (e) {
        // A failed copy must not stop the app from starting. The next read tries again.
        flaggedBytes = null; // the next read tries again
        console.warn('[PaperBroker] Could not preserve a corrupt paper account sidecar:', e);
    }
};
