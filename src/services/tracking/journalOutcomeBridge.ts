/**
 * Lets the tracker read and settle journal rows. The rows are owned by React (`useTradeLogging`), so the app
 * registers these functions while it is mounted. Without them nothing is settled, and the tracker tries again.
 */

import type { LoggedTrade } from '../../types/trade';
import type {
    JournalOutcomeSnapshot,
    JournalSettlement,
    TrackedDiagnosis,
} from '../../types/tracking';

interface JournalOutcomeBridge {
    read: (tradeId: string) => JournalOutcomeSnapshot | null;
    /** The full row, for the post-mortem's facts. */
    readTrade: (tradeId: string) => LoggedTrade | null;
    settle: (tradeId: string, settlement: JournalSettlement) => Promise<{ ok: boolean; error?: string }>;
    /** Write the post-mortem on the row and update the notebook. A note the trader wrote is kept (`preserved`). */
    applyDiagnosis: (
        tradeId: string,
        diagnosis: TrackedDiagnosis,
        postMortem: string,
    ) => Promise<{ ok: boolean; error?: string; preserved?: boolean }>;
    /** Add the closed trade to the notebook without a lesson. */
    recordSettlement: (tradeId: string) => Promise<{ ok: boolean; error?: string }>;
}

let bridge: JournalOutcomeBridge | null = null;

export const registerJournalOutcomeBridge = (next: JournalOutcomeBridge): (() => void) => {
    bridge = next;
    return () => {
        if (bridge === next) bridge = null;
    };
};

export const readJournalOutcome = (tradeId: string): JournalOutcomeSnapshot | null =>
    bridge ? bridge.read(tradeId) : null;

/** False means try again later. When it is true and a row is missing, that row was deleted. */
export const hasJournalOutcomeBridge = (): boolean => bridge !== null;

export const settleJournalTrade = async (
    tradeId: string,
    settlement: JournalSettlement,
): Promise<{ ok: boolean; error?: string }> => {
    if (!bridge) return { ok: false, error: 'the journal outcome bridge is not mounted' };
    return bridge.settle(tradeId, settlement);
};

export const readJournalTrade = (tradeId: string): LoggedTrade | null =>
    bridge ? bridge.readTrade(tradeId) : null;

export const applyJournalDiagnosis = async (
    tradeId: string,
    diagnosis: TrackedDiagnosis,
    postMortem: string,
): Promise<{ ok: boolean; error?: string; preserved?: boolean }> => {
    if (!bridge) return { ok: false, error: 'the journal outcome bridge is not mounted' };
    return bridge.applyDiagnosis(tradeId, diagnosis, postMortem);
};

export const recordJournalSettlement = async (
    tradeId: string,
): Promise<{ ok: boolean; error?: string }> => {
    if (!bridge) return { ok: false, error: 'the journal outcome bridge is not mounted' };
    return bridge.recordSettlement(tradeId);
};
