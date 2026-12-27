/** Copies closed positions from the exchange to the Trade Log and the training archive, after "Test & sync". It places no orders. */

import type { ExchangeAccountSnapshot } from '../../types/exchange';
import { getActiveUsername } from '../../utils/activeUser';
import { backfillTrainingCorpus } from '../journal/indicatorBackfill';
import { trainingRecordFromLoggedTrade } from '../learning/trainingData/archiveRecords';
import { upsertTrainingRecords } from '../learning/trainingData/trainingArchive';
import { closedFillToLoggedTrade } from './realTradeLog';
import { publishRealOrderTrade } from './ExchangeService';

/** How many trades get their indicator history per sync. */
const MAX_BACKFILL_PER_SYNC = 10;

/** Safe to run twice: the Trade Log updates a trade it already has. */
export const syncClosedFills = async (snapshot: ExchangeAccountSnapshot): Promise<void> => {
    const user = getActiveUsername();
    // Oldest first, so an order is matched to the first position it fits.
    const fills = [...(snapshot.recentClosedFills ?? [])].sort((a, b) => (a.openedAt ?? a.closedAt) - (b.openedAt ?? b.closedAt));
    const trades = fills.map(fill => closedFillToLoggedTrade(fill, snapshot));
    if (trades.length === 0) return;
    trades.forEach(publishRealOrderTrade);

    // The sync does not wait for the archive.
    void upsertTrainingRecords(trades.map(t => trainingRecordFromLoggedTrade(t)), user)
        .then(() => backfillTrainingCorpus({ user, trades, maxRecords: Math.min(MAX_BACKFILL_PER_SYNC, trades.length) }))
        .catch(error => console.warn('[exchange] closed fills were not added to the training archive:', error));
};
