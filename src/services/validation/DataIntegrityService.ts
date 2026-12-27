/** Notices at start when trades are missing, and offers a backup that has them. */

import { getPreference, setPreference, removePreference, getPreferenceObject, setPreferenceObject, PREF_KEYS } from '../infrastructure/PreferencesService';
import type { BackupMetadata } from '../infrastructure/BackupService';
import { selectRecoveryBackup } from '../../utils/backupSelection';
import { devLog } from '../../utils/devLog';

/**
 * Data integrity check result
 */
interface IntegrityCheckResult {
    valid: boolean;
    issues: string[];
    tradeCountChanged: boolean;
    previousTradeCount: number;
    currentTradeCount: number;
    hasBackups: boolean;
    latestBackup: BackupMetadata | null;
    /** A backup with more trades than now, or null. */
    recoveryBackup: BackupMetadata | null;
    /** True only for a loss that wasn't shown yet. Without this, an empty profile would warn at every start. */
    newLossAlert: boolean;
}

/**
 * What was already shown since the page loaded, because two checks can run at once. After a reload the stored key does
 * this.
 */
const alertedThisSession = new Set<string>();

/**
 * Run data integrity check on user profile
 * Call this at startup after loading user data
 */
export const checkDataIntegrity = async (
    username: string,
    currentTradeCount: number
): Promise<IntegrityCheckResult> => {
    const issues: string[] = [];

    // Get last known trade count
    const lastTradeCountStr = await getPreference(`${PREF_KEYS.LAST_TRADE_COUNT}_${username}`);
    const previousTradeCount = lastTradeCountStr ? parseInt(lastTradeCountStr, 10) : 0;

    // Check if trade count decreased (potential data loss)
    const tradeCountChanged = previousTradeCount > 0 && currentTradeCount < previousTradeCount;

    if (tradeCountChanged) {
        const lostTrades = previousTradeCount - currentTradeCount;
        issues.push(`Trade count decreased from ${previousTradeCount} to ${currentTradeCount} (${lostTrades} trades missing)`);
    }

    // Check for existing backups
    const backups = await (await import('../infrastructure/BackupService')).getBackups(username);
    const hasBackups = backups.length > 0;
    const latestBackup = backups.length > 0 ? backups[0] : null;
    // Only a backup with more trades helps. The newest was often made seconds ago, after the loss.
    const recoveryBackup = selectRecoveryBackup(backups, currentTradeCount);

    // If trade count dropped and a backup can recover it, say which.
    if (tradeCountChanged && recoveryBackup) {
        issues.push(`Backup ${new Date(recoveryBackup.timestamp).toLocaleString()} holds ${recoveryBackup.tradeCount} trades - recovery possible`);
    }

    // One message per loss. A better backup makes it a new one. When the trader adds or deletes trades, it is cleared.
    const alertKey = `${PREF_KEYS.DATA_LOSS_ALERT}_${username}`;
    const lossSignature = `${previousTradeCount}->${currentTradeCount}|${recoveryBackup?.id ?? 'none'}`;
    let newLossAlert = false;
    if (tradeCountChanged) {
        let lastAlerted = '';
        try { lastAlerted = (await getPreference(alertKey)) || ''; } catch { /* private mode */ }
        // If the log already has this loss, an older version has shown it. Don't show it again.
        if (!lastAlerted) {
            try {
                const previousLog = await getPreferenceObject<Array<{
                    event?: string;
                    data?: {
                        previousTradeCount?: number;
                        currentTradeCount?: number;
                        recoveryBackup?: { tradeCount?: number } | null;
                        latestBackup?: { tradeCount?: number } | null;
                    };
                }>>(PREF_KEYS.DATA_INTEGRITY_LOG) || [];
                const alreadyShown = previousLog.some(entry => {
                    if (entry?.event !== 'DATA_LOSS_DETECTED') return false;
                    if (entry.data?.previousTradeCount !== previousTradeCount) return false;
                    if (entry.data?.currentTradeCount !== currentTradeCount) return false;
                    // Only when that message had no backup to offer. Finding one later is news.
                    const offered = entry.data?.recoveryBackup?.tradeCount
                        ?? entry.data?.latestBackup?.tradeCount
                        ?? 0;
                    return offered <= currentTradeCount;
                });
                if (alreadyShown) {
                    lastAlerted = lossSignature;
                    await setPreference(alertKey, lossSignature);
                }
            } catch { /* no readable log — show it */ }
        }
        if (lastAlerted !== lossSignature && !alertedThisSession.has(`${username}|${lossSignature}`)) {
            newLossAlert = true;
            alertedThisSession.add(`${username}|${lossSignature}`);
            try { await setPreference(alertKey, lossSignature); } catch { /* private mode */ }
        }
    } else if (currentTradeCount > 0) {
        try { await removePreference(alertKey); } catch { /* private mode */ }
    }

    // Never store 0: the profile may still have been loading, and a real loss would then go unnoticed.
    if (currentTradeCount > 0) {
        await setPreference(`${PREF_KEYS.LAST_TRADE_COUNT}_${username}`, String(currentTradeCount));
    }

    // Update session timestamp
    await setPreference(`${PREF_KEYS.LAST_SESSION}_${username}`, new Date().toISOString());

    return {
        valid: issues.length === 0,
        issues,
        tradeCountChanged,
        previousTradeCount,
        currentTradeCount,
        hasBackups,
        latestBackup,
        recoveryBackup,
        newLossAlert,
    };
};

/** The trader added or deleted trades. That is no loss, so the count is stored and an open warning is cleared. */
export const recordIntentionalTradeCount = async (username: string, count: number): Promise<void> => {
    try {
        await setPreference(`${PREF_KEYS.LAST_TRADE_COUNT}_${username}`, String(count));
        await removePreference(`${PREF_KEYS.DATA_LOSS_ALERT}_${username}`);
    } catch (error) {
        console.warn('[DataIntegrity] Failed to record an intentional trade count:', error);
    }
};

/**
 * Create a startup backup
 * Should be called immediately after user login to preserve current state
 */
export const createStartupBackup = async (username: string): Promise<BackupMetadata | null> => {
    devLog(`[DataIntegrity] Creating startup backup for ${username}`);

    try {
        const metadata = await (await import('../infrastructure/BackupService')).createBackup(username);
        if (metadata) {
            devLog(`[DataIntegrity] Startup backup created: ${metadata.id} (${metadata.tradeCount} trades)`);
        }
        return metadata;
    } catch (error) {
        console.error('[DataIntegrity] Failed to create startup backup:', error);
        return null;
    }
};

/**
 * Get stored data version for migration handling
 */
const getDataVersion = async (username: string): Promise<number> => {
    const versionStr = await getPreference(`${PREF_KEYS.DATA_VERSION}_${username}`);
    return versionStr ? parseInt(versionStr, 10) : 0;
};

/**
 * Set data version after migration
 */
const setDataVersion = async (username: string, version: number): Promise<void> => {
    await setPreference(`${PREF_KEYS.DATA_VERSION}_${username}`, String(version));
};

/**
 * Run any necessary data migrations
 */
export const runMigrations = async (username: string): Promise<void> => {
    const currentVersion = await getDataVersion(username);

    if (currentVersion < 1) {
        // Version 1 migration: Add data version tracking
        devLog('[DataIntegrity] Running migration to version 1');
        await setDataVersion(username, 1);
    }

    // Future migrations can be added here
    // if (currentVersion < 2) { ... }
};

/**
 * Log integrity event for debugging
 */
/**
 * Log integrity event for debugging
 */
export const logIntegrityEvent = async (event: string, data?: unknown): Promise<void> => {
    const logKey = PREF_KEYS.DATA_INTEGRITY_LOG;
    try {
        const existingLog = await getPreferenceObject<Array<{ timestamp: string; event: string; data?: unknown }>>(logKey);
        const log = existingLog || [];

        log.push({
            timestamp: new Date().toISOString(),
            event,
            data,
        });

        // Keep only last 50 entries
        const trimmedLog = log.slice(-50);
        await setPreferenceObject(logKey, trimmedLog);
    } catch (error) {
        console.error('[DataIntegrity] Failed to log event:', error);
    }
};
