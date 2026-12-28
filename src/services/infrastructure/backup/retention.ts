/** Which backups to keep. */

import { phtDayKey } from '../../../utils/timezone';
import { IMPORTED_PREFIX, type BackupMetadata } from './backup';

const MAX_NEWEST = 5;
const MAX_IMPORTED = 3;
const DAILY_DAYS = 7;
const WEEKLY_WEEKS = 4;
const DAY_MS = 86_400_000;

type Backup = Pick<BackupMetadata, 'id' | 'timestamp'>;

/** A backup without a readable date counts as the oldest. */
const timeOf = ({ timestamp }: Backup): number => Date.parse(timestamp) || 0;

/** The day or the week that a backup stands for, or null when it is too old. */
const periodOf = (time: number, now: number): string | null => {
    if (time >= now - DAILY_DAYS * DAY_MS) return `day ${phtDayKey(time)}`;
    if (time >= now - (DAILY_DAYS + WEEKLY_WEEKS * 7) * DAY_MS) return `week ${Math.floor(time / (7 * DAY_MS))}`;
    return null;
};

/** Everything except the newest five, then one a day for 7 days and one a week for 4 weeks, and the newest imports. */
export const selectBackupsToDelete = (backups: readonly Backup[], now: number = Date.now()): string[] => {
    const newestFirst = [...backups].sort((a, b) => timeOf(b) - timeOf(a));
    const imported = newestFirst.filter(b => b.id.startsWith(IMPORTED_PREFIX));
    const own = newestFirst.filter(b => !b.id.startsWith(IMPORTED_PREFIX));

    const kept = new Set([...own.slice(0, MAX_NEWEST), ...imported.slice(0, MAX_IMPORTED)].map(b => b.id));
    const covered = new Set<string>();
    for (const backup of own.slice(MAX_NEWEST)) {
        const period = periodOf(timeOf(backup), now);
        if (!period || covered.has(period)) continue;
        covered.add(period);
        kept.add(backup.id);
    }
    return backups.filter(b => !kept.has(b.id)).map(b => b.id);
};
