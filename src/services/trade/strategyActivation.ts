/**
 * A model may propose to switch a strategy on or off, but only the trader does it, with one tap on a card. An active
 * strategy is in every prompt. There is one open proposal per strategy; a new one replaces it. The change goes through
 * `setStrategyStatus`, as in Settings, and can be undone for a short time.
 */

import { getStrategy } from '../learning/strategies/strategyNotebook';
import type { StrategyStatus } from '../learning/strategies/strategyPlan';
import { harnessTurn } from '../../utils/harnessMarks';
import { createPendingDecisionStore, createRevertWindowStore } from './proposalStoreFactory';

export type StrategyAction = 'activate' | 'retire';

export interface StrategyActivationProposal {
    id: string;
    slug: string;
    /** The name when it was proposed, so that the card still has it if the file is gone. */
    name: string;
    action: StrategyAction;
    /** Why, in the agent's words. Printed on the card. */
    reason: string;
    /** The status when it was proposed; the card shows it as "before". */
    currentStatus: StrategyStatus;
    proposedStatus: StrategyStatus;
    createdAt: string;
}

export type StrategyActivationState = 'confirmed' | 'dismissed';

export type StrategyActivationCheck =
    | { ok: true; proposal: StrategyActivationProposal }
    | { ok: false; refused: string };

const STATUS_FOR_ACTION: Record<StrategyAction, StrategyStatus> = {
    activate: 'active',
    retire: 'retired',
};

/** Checks a proposal against the present status. */
export const checkStrategyActivation = (input: {
    slug: unknown;
    action: unknown;
    reason: unknown;
    currentStatus: StrategyStatus;
    slugExists: boolean;
}): StrategyActivationCheck => {
    const slug = typeof input?.slug === 'string' ? input.slug.trim() : '';
    if (!slug) return { ok: false, refused: 'a strategy activation needs the plan\'s slug (get_notebook_map lists them)' };
    const action = input?.action;
    if (action !== 'activate' && action !== 'retire') {
        return { ok: false, refused: 'action must be "activate" or "retire"' };
    }
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason) return { ok: false, refused: 'a strategy change needs a reason the trader can read' };
    if (!input.slugExists) return { ok: false, refused: `no strategy file for "${slug}" — get_notebook_map lists the plans that exist` };
    if (input.currentStatus === STATUS_FOR_ACTION[action]) {
        return { ok: false, refused: `"${slug}" is already ${input.currentStatus} — a proposal must change it` };
    }
    return {
        ok: true,
        proposal: {
            // A new id per proposal, so that an earlier decision doesn't count for it.
            id: `strat-${action}-${slug}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            slug,
            name: slug,
            action,
            reason,
            currentStatus: input.currentStatus,
            proposedStatus: STATUS_FOR_ACTION[action],
            createdAt: new Date().toISOString(),
        },
    };
};

const MAX_PROPOSALS = 100;
/** Open proposals by strategy, decisions by the id of the proposal. */
const store = createPendingDecisionStore<string, StrategyActivationProposal, StrategyActivationState>(MAX_PROPOSALS);

/** Notes a proposal with the present status. It replaces an open one for the same strategy. */
export const proposeStrategyActivation = (input: { slug: unknown; action: unknown; reason: unknown }): StrategyActivationCheck => {
    const slug = typeof (input ?? {}).slug === 'string' ? (input as { slug: string }).slug.trim() : '';
    const meta = slug ? getStrategy(slug) : null;
    const checked = checkStrategyActivation({
        slug: input?.slug,
        action: input?.action,
        reason: input?.reason,
        currentStatus: meta?.status ?? 'draft',
        slugExists: !!meta,
    });
    if (!checked.ok) return checked;
    store.stage(checked.proposal.slug, { ...checked.proposal, name: meta?.name ?? checked.proposal.name });
    return checked;
};

export const pendingStrategyActivation = (slug: string): StrategyActivationProposal | undefined => store.pending(slug);

/** Every proposal still waiting for the trader. */
export const openStrategyActivations = (): StrategyActivationProposal[] => store.open();

export const strategyActivationStateOf = (proposalId: string): StrategyActivationState | undefined => store.state(proposalId);

/**
 * The trader said yes. Returns the proposal to apply. `expectedId` is the id of the tapped card: an older card for the
 * same strategy may still be on screen, and its tap must do nothing.
 */
export const confirmStrategyActivation = (slug: string, expectedId?: string): StrategyActivationProposal | undefined => {
    const proposal = store.pending(slug);
    if (!proposal) return undefined;
    if (expectedId !== undefined && proposal.id !== expectedId) return undefined;
    store.take(slug);
    store.decide(proposal.id, 'confirmed');
    return proposal;
};

/** The trader declined. Resolves the card; the plan is untouched. Same id
 *  check as confirm. */
export const dismissStrategyActivation = (slug: string, expectedId?: string): boolean => {
    const proposal = store.pending(slug);
    if (!proposal) return false;
    if (expectedId !== undefined && proposal.id !== expectedId) return false;
    store.take(slug);
    store.decide(proposal.id, 'dismissed');
    return true;
};

/** If saving failed, the proposal comes back, so that the trader can try again. */
export const restorePendingStrategyActivation = (proposal: StrategyActivationProposal): void => {
    store.restore(proposal.slug, proposal, proposal.id);
};

// Undo

/** The same time as for a risk change. */
export const STRATEGY_REVERT_WINDOW_MS = 60_000;

const revertWindows = createRevertWindowStore<{ previousStatus: StrategyStatus }>();

export const markStrategyRevertWindow = (proposalId: string, previousStatus: StrategyStatus, nowMs = Date.now()): void => {
    revertWindows.open(proposalId, { previousStatus }, STRATEGY_REVERT_WINDOW_MS, nowMs);
};

export const strategyRevertOf = (proposalId: string, nowMs = Date.now()): { previousStatus: StrategyStatus; msLeft: number } | undefined =>
    revertWindows.read(proposalId, nowMs);

export const clearStrategyRevertWindow = (proposalId: string): void => { revertWindows.clear(proposalId); };

/** After a reload: brings back a card stored with its message, open or already decided. */
export const seedStrategyActivationForHydration = (proposal: StrategyActivationProposal, decidedState?: StrategyActivationState): void => {
    if (decidedState) {
        store.seedDecided(proposal.id, decidedState);
        return;
    }
    store.seedPending(proposal.slug, proposal);
};

export const __clearStrategyActivationsForTests = (): void => {
    store.clear();
    revertWindows.clearAll();
};

/** For tests, which have no notebook. */
export const __seedPendingStrategyForTests = (proposal: StrategyActivationProposal): void => {
    store.seedPending(proposal.slug, proposal);
};

// Notes to the model

/** The status changed. An active strategy is now in the prompts, a retired one isn't. */
export const formatStrategyActivationAppliedForModel = (p: StrategyActivationProposal): string => harnessTurn(
    `[STRATEGY ${p.action === 'activate' ? 'ACTIVATED' : 'RETIRED'} — the app, not the trader] The trader CONFIRMED your proposal:`
    + ` plan "${p.name}" (${p.slug}) is ${p.proposedStatus} (was ${p.currentStatus}).`
    + `${p.action === 'activate' ? ' Its rules join the seat context from the next turn.' : ' Its rules leave the seat context from the next turn; the record stays for evidence.'}`
    + ` Do not propose another change to the same plan without a new reason; a revert is the trader's call, not yours.`,
);

/** The change was undone. `previousStatus` is what it really went back to. */
export const formatStrategyActivationRevertedForModel = (p: StrategyActivationProposal, previousStatus: StrategyStatus): string => harnessTurn(
    `[STRATEGY CHANGE REVERTED — the app, not the trader] The trader reverted your confirmed change:`
    + ` plan "${p.name}" (${p.slug}) is back at ${previousStatus} (from ${p.proposedStatus}).`
    + ` Reason with the restored status; do not re-propose the same change without something new.`,
);
