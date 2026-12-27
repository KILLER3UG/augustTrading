/**
 * What happens when August sees that a trade ended. The trader's rule for the coin goes first. A plan that expired
 * while open is only shown, because its result isn't clear. Otherwise the setting decides.
 */

import type { AutoJournalPolicy } from './autoJournalRules';

export type OutcomeSettlement = 'automatic' | 'confirm' | 'shadow';

export interface SettlementInput {
    /** Whether the setup is on the watch list. */
    watched: boolean;
    /** The trader's rule for this coin. */
    policy: AutoJournalPolicy;
    /** The setting for all coins. */
    settlement: OutcomeSettlement;
    expiredOpen: boolean;
}

export type SettlementAction =
    /** The trader said no for this coin. */
    | 'ignore'
    /** Shown, and saved only when the trader acts. */
    | 'notify-only'
    /** Shown and never saved. */
    | 'shadow'
    | 'log-now'
    /** Saved after a short time to undo. */
    | 'log-after-undo';

export const settlementActionFor = (input: SettlementInput): SettlementAction => {
    if (input.expiredOpen) return 'notify-only';
    if (input.policy === 'deny') return 'ignore';
    if (input.policy === 'always') return 'log-now';
    if (input.settlement === 'shadow') return 'shadow';
    if (input.settlement === 'confirm') return 'notify-only';
    return 'log-after-undo';
};

export const SETTLEMENT_UNDO_MS = 15_000;

/** An older result gets no message, because the trader has known it for days. It is still in the journal. */
export const SHADOW_STALE_NEWS_MS = 24 * 60 * 60 * 1000;

/** A result without a readable time counts as new. */
export const isStaleShadowNews = (
    hitAt: string | undefined,
    now = Date.now(),
    windowMs = SHADOW_STALE_NEWS_MS,
): boolean => {
    if (!hitAt) return false;
    const t = Date.parse(hitAt);
    return Number.isFinite(t) && now - t > windowMs;
};
