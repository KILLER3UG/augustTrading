/**
 * A model may propose to correct a trade's result, but only the trader can apply it, on a card. The change goes through
 * the same function as one made by hand (useTradeJournalActions), which also marks it as a correction. One open
 * proposal per trade.
 */

import { TradeOutcome } from '../../types/enums';
import { createPendingDecisionStore } from './proposalStoreFactory';

/** At least one of outcome, pnlAmount and pnlPercent must be set. */
export interface SettlementCorrectionProposal {
    /** The journal row this corrects. The join key, and the card's identity. */
    tradeId: string;
    /** The outcome the agent says is right. Omit to leave the outcome alone. */
    outcome?: TradeOutcome;
    /** Absolute PnL in the row's own captured unit ($, or leveraged %). */
    pnlAmount?: number;
    /** PnL as a percentage, when the row carries one. */
    pnlPercent?: number;
    /** The entry the candles show, when the noted one was wrong or missed. */
    correctedEntry?: number;
    /** Why the row is wrong, in the agent's words. Printed on the card. */
    reason: string;
}

/** Only so that the card isn't shown again. The row itself is the record. */
export type SettlementCorrectionState = 'confirmed' | 'dismissed';

export type SettlementCorrectionRefusal =
    | 'a correction needs a trade row to correct'
    | 'a correction needs a reason the trader can read'
    | 'a correction must change at least one field - outcome, pnlAmount, pnlPercent or correctedEntry';

export type SettlementCorrectionCheck =
    | { ok: true; proposal: SettlementCorrectionProposal }
    | { ok: false; refused: SettlementCorrectionRefusal };

const MAX_CORRECTIONS = 500;

/** Open proposals and decisions, both by trade. Kept after applying, so that the same one can't be confirmed twice. */
const store = createPendingDecisionStore<string, SettlementCorrectionProposal, SettlementCorrectionState>(MAX_CORRECTIONS);

/** Checks a proposal. One that changes nothing is refused. */
export const checkSettlementCorrection = (input: unknown): SettlementCorrectionCheck => {
    const raw = (input ?? {}) as Partial<SettlementCorrectionProposal>;
    const tradeId = typeof raw.tradeId === 'string' ? raw.tradeId.trim() : '';
    if (!tradeId) return { ok: false, refused: 'a correction needs a trade row to correct' };
    const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
    if (!reason) return { ok: false, refused: 'a correction needs a reason the trader can read' };
    const changesField = raw.outcome !== undefined
        || (typeof raw.pnlAmount === 'number' && Number.isFinite(raw.pnlAmount))
        || (typeof raw.pnlPercent === 'number' && Number.isFinite(raw.pnlPercent))
        || (typeof raw.correctedEntry === 'number' && Number.isFinite(raw.correctedEntry));
    if (!changesField) {
        return { ok: false, refused: 'a correction must change at least one field - outcome, pnlAmount, pnlPercent or correctedEntry' };
    }
    return { ok: true, proposal: { ...raw, tradeId, reason } as SettlementCorrectionProposal };
};

/** Notes a proposal, or returns why not. A trade whose correction was confirmed isn't opened again. */
export const proposeSettlementCorrection = (input: unknown): SettlementCorrectionCheck => {
    const checked = checkSettlementCorrection(input);
    if (!checked.ok) return checked;
    if (store.state(checked.proposal.tradeId) === 'confirmed') {
        return { ok: false, refused: 'a correction needs a trade row to correct' };
    }
    store.stage(checked.proposal.tradeId, checked.proposal);
    return checked;
};

/** The live proposal for a row, or undefined. This is what the card renders. */
export const pendingSettlementCorrection = (tradeId: string): SettlementCorrectionProposal | undefined =>
    store.pending(tradeId);

/** What the trader decided, or undefined while the card is still open. */
export const settlementCorrectionStateOf = (tradeId: string): SettlementCorrectionState | undefined =>
    store.state(tradeId);

/** The trader said yes. The row is the record from here on. */
export const confirmSettlementCorrection = (tradeId: string): boolean => {
    if (!store.has(tradeId)) return false;
    store.take(tradeId);
    store.decide(tradeId, 'confirmed');
    return true;
};

/** The trader declined. Same contract as confirm: it resolves the card, and the
 *  row is untouched. */
export const dismissSettlementCorrection = (tradeId: string): boolean => {
    if (!store.has(tradeId)) return false;
    store.take(tradeId);
    store.decide(tradeId, 'dismissed');
    return true;
};

/** After a reload: brings back a card stored with its message, open or already decided. */
export const seedSettlementCorrectionForHydration = (proposal: SettlementCorrectionProposal, decidedState?: SettlementCorrectionState): void => {
    if (decidedState) {
        store.seedDecided(proposal.tradeId, decidedState);
        return;
    }
    store.seedPending(proposal.tradeId, proposal);
};

/** Every open proposal, for a surface that renders a queue rather than a card. */
export const openSettlementCorrections = (): SettlementCorrectionProposal[] => store.open();

export const __clearSettlementCorrectionsForTests = (): void => {
    store.clear();
};