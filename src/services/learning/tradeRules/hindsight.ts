/** Tells what a trader could know when entering a trade from what only its result showed. A rule may use only the first. */

const KNOWN_AT_ENTRY = /regime|htf|higher.?timeframe|structure|confluence|r:?r|risk.?reward|session plan|liquidity|level distance|gate|atr|vwap/i;

/** Phrases that make sense only after a trade has ended. */
const HINDSIGHT_PHRASE = /\b(after entry|once entered|stopped (me )?out|right before reversing|reversed after|would have won|should have (waited|held|moved stop)|turned around|wicked out|after resolution|with hindsight|knew it would)\b/i;

/** Measurements that exist only after a trade has ended. */
const RESULT_FACT = /\b(mae|mfe|final outcome|time[\s-]to[\s-]resolution|sl[\s-]*(?:hit|touched)?[\s-]*then[\s-]*revers|stopped[\s-]out[\s-]*then[\s-]*revers)/i;

/** Also about the result, but too common to call the whole text hindsight. */
const RESULT_WORD = /\b(win|loss|outcome|result|excursion)\b/i;

export interface HindsightAudit {
    knowableAtEntry: string[];
    visibleOnlyAfterResolution: string[];
    contaminated: boolean;
    reason?: string;
}

export const detectHindsightBias = (text: string): boolean => HINDSIGHT_PHRASE.test(text) || RESULT_FACT.test(text);

/** Sorts what was seen in a trade. Anything it does not recognize counts as seen after the result. */
export const splitByHindsight = (observations: string[]): HindsightAudit => {
    const items = observations.map(item => item.trim()).filter(Boolean);
    const isKnowable = (item: string): boolean =>
        KNOWN_AT_ENTRY.test(item) && !RESULT_WORD.test(item) && !detectHindsightBias(item);
    const contaminated = items.some(detectHindsightBias);
    return {
        knowableAtEntry: items.filter(isKnowable),
        visibleOnlyAfterResolution: items.filter(item => !isKnowable(item)),
        contaminated,
        ...(contaminated ? {
            reason: 'Hindsight detected: observations include facts visible only after resolution; a rule may use only what was knowable at entry.',
        } : {}),
    };
};
