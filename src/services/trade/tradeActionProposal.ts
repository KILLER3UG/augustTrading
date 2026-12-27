/**
 * A model's proposal to move the levels of a planned trade (`update_trade`) or to close it (`close_trade`). It shows as
 * a card, and only the trader's yes carries it out, through the journal. This file only remembers the proposal and the
 * decision. Works like `settlementCorrection`.
 */

import { createPendingDecisionStore } from './proposalStoreFactory';

/** What the agent is proposing to do to an armed plan. */
export type TradeActionKind = 'update' | 'close';

export interface TradeActionProposal {
    id: string;
    kind: TradeActionKind;
    /** The armed plan this acts on — the join key and the card's identity. */
    planId: string;
    /** Why, in the agent's words. Printed on the card. */
    reason: string;
    /** `update` only: the replacement levels. Omitted fields are left alone. */
    entry?: number;
    stopLoss?: number;
    takeProfits?: number[];
}

export type TradeActionState = 'confirmed' | 'dismissed';

export type TradeActionRefusal =
    | 'an action needs the plan id it acts on'
    | 'an action needs a reason the trader can read'
    | 'a level update must change at least one level - entry, stopLoss or takeProfits'
    | 'takeProfits must be 1 to 5 prices, in order'
    | 'levels must be finite numbers';

export type TradeActionCheck =
    | { ok: true; proposal: TradeActionProposal }
    | { ok: false; refused: TradeActionRefusal };

const MAX_PROPOSALS = 500;

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Checked before there is a card, so that none shows that would change nothing or set a level to something that isn't a
 * number.
 */
export const checkTradeActionProposal = (input: unknown): TradeActionCheck => {
    const raw = (input ?? {}) as Partial<TradeActionProposal>;
    const kind: TradeActionKind = raw.kind === 'close' ? 'close' : 'update';
    const planId = typeof raw.planId === 'string' ? raw.planId.trim() : '';
    if (!planId) return { ok: false, refused: 'an action needs the plan id it acts on' };
    const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
    if (!reason) return { ok: false, refused: 'an action needs a reason the trader can read' };

    if (kind === 'close') {
        return {
            ok: true,
            proposal: { id: `${kind}-${planId}`, kind, planId, reason },
        };
    }

    // `update`: at least one level must change, and all must be real numbers.
    const hasEntry = raw.entry !== undefined;
    const hasStop = raw.stopLoss !== undefined;
    const hasTps = Array.isArray(raw.takeProfits) && raw.takeProfits.length > 0;
    if (!hasEntry && !hasStop && !hasTps) {
        return { ok: false, refused: 'a level update must change at least one level - entry, stopLoss or takeProfits' };
    }
    if ((hasEntry && !finite(raw.entry)) || (hasStop && !finite(raw.stopLoss))) {
        return { ok: false, refused: 'levels must be finite numbers' };
    }
    let takeProfits: number[] | undefined;
    if (hasTps) {
        const list = raw.takeProfits as unknown[];
        if (list.length > 5 || !list.every(finite)) {
            return { ok: false, refused: 'takeProfits must be 1 to 5 prices, in order' };
        }
        takeProfits = list.map(Number);
    }
    return {
        ok: true,
        proposal: {
            id: `${kind}-${planId}`,
            kind,
            planId,
            reason,
            ...(hasEntry ? { entry: Number(raw.entry) } : {}),
            ...(hasStop ? { stopLoss: Number(raw.stopLoss) } : {}),
            ...(takeProfits ? { takeProfits } : {}),
        },
    };
};

const store = createPendingDecisionStore<string, TradeActionProposal, TradeActionState>(MAX_PROPOSALS);

/** Notes a proposal. A plan with a decision isn't opened again, or it could be applied twice. */
export const proposeTradeAction = (input: unknown): TradeActionCheck => {
    const checked = checkTradeActionProposal(input);
    if (!checked.ok) return checked;
    if (store.state(checked.proposal.planId) === 'confirmed') {
        return { ok: false, refused: 'an action needs the plan id it acts on' };
    }
    store.stage(checked.proposal.planId, checked.proposal);
    return checked;
};

/** The live proposal for a plan, or undefined. This is what the card renders. */
export const pendingTradeAction = (planId: string): TradeActionProposal | undefined =>
    store.pending(planId);

/** What the trader decided, or undefined while the card is still open. */
export const tradeActionStateOf = (planId: string): TradeActionState | undefined =>
    store.state(planId);

/** The trader confirmed. Clears the proposal — the row is the record from here. */
export const confirmTradeAction = (planId: string): boolean => {
    if (!store.has(planId)) return false;
    store.take(planId);
    store.decide(planId, 'confirmed');
    return true;
};

/** The trader declined. Resolves the card; the plan is untouched. */
export const dismissTradeAction = (planId: string): boolean => {
    if (!store.has(planId)) return false;
    store.take(planId);
    store.decide(planId, 'dismissed');
    return true;
};

export const openTradeActionProposals = (): TradeActionProposal[] => store.open();

/** After a reload: brings back a card, open or already decided. */
export const seedTradeActionForHydration = (proposal: TradeActionProposal, decidedState?: TradeActionState): void => {
    if (decidedState) {
        store.seedDecided(proposal.id, decidedState);
        return;
    }
    store.seedPending(proposal.planId, proposal);
};

export const __clearTradeActionProposalsForTests = (): void => {
    store.clear();
};