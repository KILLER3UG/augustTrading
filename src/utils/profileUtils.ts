import { UserProfile } from '../types';
import { isRecord } from './isRecord';

export const isValidUserProfile = (obj: unknown): obj is UserProfile => {
    if (!isRecord(obj)) return false;
    const { username, conversations, tradeLog, settings } = obj;
    if (typeof username !== 'string' || !Array.isArray(conversations) || !Array.isArray(tradeLog)) return false;
    if (!isRecord(settings) || !Array.isArray(settings.activeFrameworks)) return false;

    if (conversations.length > 0) {
        const firstConv: unknown = conversations[0];
        if (!isRecord(firstConv) || typeof firstConv.id !== 'string' || !Array.isArray(firstConv.messages)) {
            return false;
        }
    }

    // Every row, not just the first: one poisoned row is enough to break the
    // CSV export, and a validator that samples cannot promise the shape the
    // readers depend on. And `typeof x === 'object'` is TRUE for `null`, which
    // is how an imported profile with `analysis: null` passed and then threw at
    // `t.analysis.coinName` in reportExport (the 2026-10-27 audit A-7).
    for (const trade of tradeLog as unknown[]) {
        if (!isRecord(trade) || typeof trade.id !== 'string' || typeof trade.outcome !== 'string') return false;
        if (!isRecord(trade.analysis)) return false;
    }

    return true;
};
