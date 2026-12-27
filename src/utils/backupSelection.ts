/**
 * Which backup to offer when trades are missing: the one with the most trades, if it has more than there are now. Not
 * the newest, which is often made after the loss.
 */

interface BackupCandidate {
    id: string;
    timestamp: string;
    tradeCount: number;
}

/** Highest trade count wins; equal counts prefer the newer backup. */
export const selectRecoveryBackup = <T extends BackupCandidate>(
    backups: readonly T[],
    currentTradeCount: number,
): T | null => {
    let best: T | null = null;
    for (const backup of backups) {
        if (backup.tradeCount <= currentTradeCount) continue;
        if (!best
            || backup.tradeCount > best.tradeCount
            || (backup.tradeCount === best.tradeCount
                && new Date(backup.timestamp).getTime() > new Date(best.timestamp).getTime())) {
            best = backup;
        }
    }
    return best;
};
