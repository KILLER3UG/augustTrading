/** The one line the model menu shows after a refresh, worded from what happened. */

import type { ModelRefreshOutcome } from '../types/provider';

/** Past this many removed models the line gives the count alone. */
const NAMED_REMOVALS = 2;

export const refreshStatusText = (outcome: ModelRefreshOutcome | void | 'error'): string => {
    if (outcome === 'error' || (outcome && outcome.successes === 0 && outcome.failed > 0)) {
        return 'Couldn’t reach provider — kept saved list';
    }
    if (!outcome) return 'Up to date';
    const { failed, freshCount, removed, keptByHand, cutOff } = outcome;
    const names = removed.length <= NAMED_REMOVALS ? ` (${removed.join(', ')})` : '';
    return [
        freshCount > 0 || removed.length > 0 ? 'Updated' : 'Up to date',
        freshCount > 0 && `+${freshCount} new`,
        removed.length > 0 && `${removed.length} removed${names}`,
        // A model that stays although the provider no longer lists it would
        // otherwise read as a refresh that missed it.
        keptByHand.length > 0 && `kept ${keptByHand.length} you set up yourself`,
        cutOff > 0 && `${cutOff} list${cutOff === 1 ? '' : 's'} incomplete, nothing removed from ${cutOff === 1 ? 'it' : 'them'}`,
        // A partial failure is still news: "Up to date" over a provider that
        // never answered would claim a check that did not happen.
        failed > 0 && `${failed} unreachable`,
    ].filter(Boolean).join(' · ');
};
