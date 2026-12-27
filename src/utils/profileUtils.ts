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

    // Checks every trade, because one broken one stops the export. `typeof null` is 'object' too, so null needs its own
    // check.
    for (const trade of tradeLog as unknown[]) {
        if (!isRecord(trade) || typeof trade.id !== 'string' || typeof trade.outcome !== 'string') return false;
        if (!isRecord(trade.analysis)) return false;
    }

    return true;
};
