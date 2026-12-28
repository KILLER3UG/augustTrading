import { runMonthlyReportIfDue } from '../../services/learning/periodReviews/monthlyReport';
import { runWeeklyReviewIfDue } from '../../services/learning/periodReviews/weeklyReview';
import {
    checkDataIntegrity,
    createStartupBackup,
    logIntegrityEvent,
    runMigrations,
} from '../../services/validation/DataIntegrityService';
import type { LoggedTrade } from '../../types';
import { devLog } from '../../utils/devLog';
import type { IsStale, ProfileLoaderArgs } from './types';

const DATA_LOSS_TOAST_MS = 15_000;

const warnFailed = (job: string) => (e: unknown): void => {
    console.warn(`[${job}] boot pass failed:`, e instanceof Error ? e.message : e);
};

/** The weekly review, the monthly report and the cleanup of the memories, each only when it is due. */
export const runPeriodicReviews = (username: string, trades: LoggedTrade[]): void => {
    void runWeeklyReviewIfDue(username, trades).then(review => {
        if (review) devLog('[WeeklyReview] digest generated:', review.impulse.slice(0, 80));
    }).catch(warnFailed('WeeklyReview'));

    void runMonthlyReportIfDue(username, trades).then(report => {
        if (report) devLog('[MonthlyReport] card generated for period ending', report.generatedAt.slice(0, 10));
    }).catch(warnFailed('MonthlyReport'));

    void import('../../services/learning/memoryHygiene')
        .then(m => m.runMemoryHygieneIfDue(username))
        .catch(warnFailed('MemoryHygiene'));
};

/** Data upgrades, backups and the check for lost trades. Nothing on screen waits for it. */
export const runUpkeep = async (
    username: string,
    tradeCount: number,
    toast: ProfileLoaderArgs['toast'],
    isStale: IsStale,
): Promise<void> => {
    try {
        await runMigrations(username);
        if (isStale()) return;
        createStartupBackup(username).catch(err => console.warn('[DataIntegrity] Startup backup failed:', err));
        void import('../../services/infrastructure/BackupService').then(m => m.startAutoBackup(username));

        const check = await checkDataIntegrity(username, tradeCount);
        // The same loss is reported only once.
        if (isStale() || !check.valid || !check.tradeCountChanged || !check.newLossAlert) return;
        logIntegrityEvent('DATA_LOSS_DETECTED', check);
        const counts = 'Your trade log has fewer trades than before '
            + `(${check.previousTradeCount} → ${check.currentTradeCount}).`;
        const backup = check.recoveryBackup;
        toast.warning('Data issue detected', backup
            ? `${counts} A backup with ${backup.tradeCount} trades from `
                + `${new Date(backup.timestamp).toLocaleString()} is available — open Settings → Data to restore it.`
            : `${counts} No backup holds more trades, so export your data regularly to prevent future loss.`,
        DATA_LOSS_TOAST_MS);
    } catch (e) {
        console.warn('[Boot] deferred maintenance failed:', e);
    }
};
