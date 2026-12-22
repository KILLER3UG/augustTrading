/**
 * LevelCitations — the reader for `TradeAnalysis.levelCitations`.
 *
 * The field has been written by the model and checked at the schema boundary
 * since `schemas/tradeAnalysis.ts` gained it, and NOTHING in `src/` ever read
 * it. The model could name the source of its entry, stop and target and the
 * answer still rendered three bare prices — indistinguishable from a level the
 * model invented. A citation nobody reads is a promise nobody keeps, so an
 * uncited level now says so on the card instead of looking sourced.
 *
 * This is a MEASUREMENT, never a rule:
 *   - it does not remove a level, rewrite a price or refuse an output;
 *   - a level with no citation renders `uncited`, which is a fact about the
 *     evidence, not a warning colour (the charter reserves colour for
 *     direction and interaction);
 *   - a level the model never mentioned still renders. The refusal path here is
 *     the *label* `uncited`, not a missing row.
 *
 * Matching is by LABEL and never by price. `levelCitations[].label` is the
 * model's own name for a level; the price beside it is a restatement of that
 * same level, so matching on it would let a citation claim the source of a
 * *different* level sitting at the same number. A citation whose label names
 * nothing in this plan simply never matches — the evidence list can explain it,
 * and this module will not credit it to the nearest price.
 */

import type { LevelCitation } from '../../types/analysis';

type LevelKind = 'entry' | 'stop' | 'target';

/** 'cited' = the model named a source for this level. 'uncited' = it did not. */
type LevelCitationState = 'cited' | 'uncited';

/**
 * A label that IS a level's name. Containing the word is not enough: "Support
 * below entry" and "Stop hunt low" name some other price. Only a short list of
 * words may stand before the name, and only a price, a place or a separator may
 * come straight after it. Any other label stays uncited, because a false
 * "sourced" is worse than a false "uncited". Order types belong to the entry
 * ("Buy stop entry").
 */
const LEVEL_LABEL = new RegExp(
    '^(?:(?:long|short|first|primary|main|initial|planned|suggested|price|hard) )*(?:'
    + '(?<entry>(?:(?:buy|sell|limit|market|stop) )*entr(?:y|ies)|fills?)'
    + '|(?<stop>sl|stop(?: ?loss)?|invalid(?:ation|ated)?)'
    + '|(?<target>tps?|(?:profit |reward )?targets?|take ?profits?|profit|reward)'
    + ')(?![a-z])'
    + '(?<rest>$| ;.*| ?\\d.*| (?:price|level|points?|zone|area|order|trigger|at|above|below|under|over|near|beyond|behind|from|for|on)(?![a-z]).*)$',
);
/** The number right after the name: "2", " 2", " ; 2", " level 2". Not "4h", "2%" or "2.15". */
const INDEX = /^(?: (?:price|level|points?|zone))?(?: ;)? ?(\d{1,2})(?=[abc](?![a-z\d])|(?![a-z%]))(?![\d.,]*\d)/;
/** The rest of the label names a later level: "Target (second)", "Entry order 2". */
const LATER = /(?<![a-z\d])(?:second(?:ary)?|third|fourth|final|last|next|runner|stretch|extended|max|alt(?:ernate|ernative)?|add|dca|scale|re|two|three|ii|iii|[2-9](?:nd|rd|th)|(?:t|tps?|targets?|entry|area|order|trigger|level|tranche|leg|part|limit) ?[2-9](?![a-z\d.,%]))(?![a-z\d])/;
/** The rest names the stop: "Entry - stop loss". Not "Entry above stop". */
const NAMES_STOP = /(?<![a-z])(?<!(?:at|above|below|under|over|near|beyond|behind|from) )(?:sl|stop(?:s| ?loss)?|invalidation)(?![a-z])/;
/** Past this a bare number is a price ("Entry 84"), not a count of levels. */
const MAX_INDEX = 20;

/** What a model writes when it has no source to give. */
const NO_SOURCE = /^(?:$|(?:no|none|not|n ?a|nil|null|undefined|unknown|tb[da]|unspecified|unsourced|uncited|missing)(?: |$))/;

/** The mark a level carries once it has been graded against the citations. */
export interface LevelCitationMark {
    kind: LevelKind;
    /** The level's own label as it is drawn on the card. */
    label: string;
    state: LevelCitationState;
    /** The credited source id, or null when nothing was credited. */
    sourceId: string | null;
    /** The citation's own wording, so the tooltip can quote it verbatim. */
    citedBy: string | null;
}

/** Lower-case words with one separator, ";". "stopLoss" and "stop_loss" read
 *  alike, and the zero-based "takeProfit[1]" reads as the second target it is. */
const words = (label: string): string => label
    .replace(/\[(\d+)\]|(?<=[a-z])\.(\d+)(?=\.|$)/gi, (_, bracket?: string, dotted?: string) => ` ${Number(bracket ?? dotted) + 1} `)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[():;/|]|,(?!\d)|\s[-–—]\s/g, ' ; ')
    .replace(/[^a-z0-9.,%;]+|\.(?!\d)/g, ' ')
    .replace(/ +/g, ' ')
    .trim();

/**
 * The ONE level a citation names, or null. Read from the citation's side so a
 * source can never be credited twice: asking each level in turn "does any
 * citation fit you?" once marked all three levels sourced by a single citation.
 *
 * The card draws the first entry and the first target, so a label for a later
 * one credits nothing. A plan has one stop, so a number beside it ("SL 2 ATR")
 * is never an index.
 */
const levelNamedBy = (label: string): LevelKind | null => {
    const found = LEVEL_LABEL.exec(words(label))?.groups;
    if (!found) return null;
    if (found.stop) return 'stop';
    const index = Number(INDEX.exec(found.rest)?.[1] ?? 1);
    if ((index > 1 && index <= MAX_INDEX) || LATER.test(found.rest) || NAMES_STOP.test(found.rest)) return null;
    return found.entry ? 'entry' : 'target';
};

const hasSource = (c: LevelCitation): boolean => typeof c.sourceId === 'string' && !NO_SOURCE.test(c.sourceId.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim());

/**
 * Grade ONE level against the model's citations. The first citation that names
 * this level and gives a source wins, in the order the model listed them — a plan that cites
 * the same level twice is a wording problem for the evidence list, not a tie
 * this function invents a winner for.
 */
const citationForLevel = (
    kind: LevelKind,
    label: string,
    citations: readonly LevelCitation[] | undefined,
): LevelCitationMark => {
    const hit = (citations ?? []).find((c) => typeof c?.label === 'string' && hasSource(c) && levelNamedBy(c.label) === kind);
    return hit
        ? { kind, label, state: 'cited', sourceId: hit.sourceId ?? null, citedBy: hit.label ?? null }
        : { kind, label, state: 'uncited', sourceId: null, citedBy: null };
};

interface LevelCitationSummary {
    marks: LevelCitationMark[];
    /** Marks keyed by kind, so a card can address one level without searching. */
    byKind: Partial<Record<LevelKind, LevelCitationMark>>;
    cited: number;
    uncited: number;
    total: number;
    /** How many citations the model actually declared, read or not. */
    declared: number;
}

/** Grade a whole plan. One call per card, so the marks can never disagree. */
export const summarizeLevelCitations = (
    levels: readonly { kind: LevelKind; label: string }[],
    citations: readonly LevelCitation[] | undefined,
): LevelCitationSummary => {
    const marks = levels.map((l) => citationForLevel(l.kind, l.label, citations));
    const byKind: Partial<Record<LevelKind, LevelCitationMark>> = {};
    for (const mark of marks) byKind[mark.kind] = mark;
    return {
        marks,
        byKind,
        cited: marks.filter((m) => m.state === 'cited').length,
        uncited: marks.filter((m) => m.state === 'uncited').length,
        total: marks.length,
        declared: citations?.length ?? 0,
    };
};

/**
 * The word the card draws. Two constants, so the UI and the contract check pin
 * the same two strings — a silent rename here would otherwise leave the check
 * green while the trader reads a new word.
 */
export const CITATION_TAG_CITED = (sourceId: string): string => `src:${sourceId}`;
export const CITATION_TAG_UNCITED = 'uncited';

/** The tooltip for a mark: what was credited, or that nothing was. */
export const citationTagText = (mark: LevelCitationMark): string =>
    mark.state === 'cited'
        ? `sourced: ${mark.citedBy ?? mark.label}${mark.sourceId ? ` · ${mark.sourceId}` : ''}`
        : 'no source recorded for this level';