/**
 * Shows for the entry, the stop and the target whether the model named a source. Nothing is changed or refused; a level
 * without a source is marked `uncited`. Matched by the level's name and never by price, because the price in a citation
 * is only repeated.
 */

import type { LevelCitation } from '../../types/analysis';

type LevelKind = 'entry' | 'stop' | 'target';

/** 'cited' = the model named a source for this level. 'uncited' = it did not. */
type LevelCitationState = 'cited' | 'uncited';

/**
 * The label must be the level's name. "Support below entry" and "Stop hunt low" mean another price. Only a few words
 * may come before the name, and only a price, a place or a separator after it. When in doubt it stays uncited, because
 * a false source is worse. "Buy stop entry" is an entry.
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

/**
 * Small letters and one separator, ";". "stopLoss" and "stop_loss" become the same, and "takeProfit[1]" is the second
 * target.
 */
const words = (label: string): string => label
    .replace(/\[(\d+)\]|(?<=[a-z])\.(\d+)(?=\.|$)/gi, (_, bracket?: string, dotted?: string) => ` ${Number(bracket ?? dotted) + 1} `)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[():;/|]|,(?!\d)|\s[-–—]\s/g, ' ; ')
    .replace(/[^a-z0-9.,%;]+|\.(?!\d)/g, ' ')
    .replace(/ +/g, ' ')
    .trim();

/**
 * The one level a citation names, or null; so a source never counts for two. The card shows only the first entry and
 * the first target, so a later one counts for nothing. There is only one stop, so in "SL 2 ATR" the number isn't an
 * index.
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

/** The first citation that names this level and has a source. */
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

/** The text on the card. The contract check reads these two as well. */
export const CITATION_TAG_CITED = (sourceId: string): string => `src:${sourceId}`;
export const CITATION_TAG_UNCITED = 'uncited';

/** The tooltip for a mark: what was credited, or that nothing was. */
export const citationTagText = (mark: LevelCitationMark): string =>
    mark.state === 'cited'
        ? `sourced: ${mark.citedBy ?? mark.label}${mark.sourceId ? ` · ${mark.sourceId}` : ''}`
        : 'no source recorded for this level';