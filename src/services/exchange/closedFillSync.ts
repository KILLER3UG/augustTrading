/**
 * Brings the closed positions an exchange reports into the Trade Log and the
 * training archive. Runs after "Test & sync"; it places no orders.
 */
import type { ExchangeAccountSnapshot } from '../../types/exchange';
import { getActiveUsername } from '../../utils/activeUser';
import { backfillTrainingCorpus } from '../journal/indicatorBackfill';
import { trainingRecordFromLoggedTrade, upsertTrainingRecords } from '../learning/trainingArchive';
import { closedFillToLoggedTrade } from './exchangeCore';
import { publishRealOrderTrade } from './ExchangeService';

/** Each sync adds indicator history to at most this many trades. */
const MAX_BACKFILL_PER_SYNC = 10;

/** The Trade Log skips a fill it already has, so syncing twice is safe. */
export const syncClosedFills = async (snapshot: ExchangeAccountSnapshot): Promise<void> => {
    const user = getActiveUsername();
    const trades = (snapshot.recentClosedFills ?? []).map(fill => closedFillToLoggedTrade(fill, snapshot));
    if (trades.length === 0) return;
    trades.forEach(publishRealOrderTrade);

    // Not awaited: the sync result must not wait for the archive.
    void upsertTrainingRecords(trades.map(t => trainingRecordFromLoggedTrade(t)), user)
        .then(() => backfillTrainingCorpus({ user, trades, maxRecords: Math.min(MAX_BACKFILL_PER_SYNC, trades.length) }))
        .catch(error => console.warn('[exchange] closed fills were not added to the training archive:', error));
};
