/** Picks recent refusals and quick stop-outs that fit what the trader is looking at, as a warning beside their message. */
import { clipSnippet, contextWords, matchContext, type ContextWords, type TurnContext } from './contextMatch';

/** A stop-out is immediate when the trade never got this far into profit. */
const IMMEDIATE_STOP_MAX_PEAK_R = 0.3;

export interface FailureDeclineInput {
    id?: string;
    symbol?: string;
    direction?: string;
    reason: string;
    regime?: string;
    session?: string;
    createdAt?: string;
}

export interface FailureStopOutInput {
    id?: string;
    symbol: string;
    direction?: string;
    outcomeR: number;
    mfeR?: number;
    regime?: string;
    session?: string;
    closedAtMs?: number;
    playbook?: string;
}

export interface FailureEpisodeRecallInput extends TurnContext {
    declines?: readonly FailureDeclineInput[] | null;
    immediateStopOuts?: readonly FailureStopOutInput[] | null;
    maxItems?: number;
}

export interface FailureEpisodeItem {
    id: string;
    kind: 'decline' | 'immediate_stop_out';
    score: number;
    matchedTerms: string[];
    text: string;
    at: string;
}

export interface FailureEpisodeRecallResult {
    items: FailureEpisodeItem[];
    promptTailBlock: string;
}

/** The text August fills in when no reason was given. */
const UNSTATED_DECLINE_RE = /without a stated reason\.?$/i;

const declineWarning = (d: FailureDeclineInput, idx: number, words: ContextWords): FailureEpisodeItem | null => {
    const reason = (d?.reason ?? '').trim();
    if (!reason || UNSTATED_DECLINE_RE.test(reason)) return null;
    const match = matchContext(words, reason, d);
    if (match.score === 0) return null;
    const meta = [d.symbol?.toUpperCase(), d.direction && d.direction !== 'Neutral' ? d.direction : '', d.regime, d.session]
        .filter(Boolean)
        .join(' · ');
    const text = `Prior decline (${meta || 'desk'}): ${clipSnippet(reason, 180)}`;
    return { id: d.id || `decline:${idx}`, kind: 'decline', ...match, text, at: d.createdAt ?? '' };
};

const stopOutWarning = (s: FailureStopOutInput, idx: number, words: ContextWords): FailureEpisodeItem | null => {
    if (!s || !Number.isFinite(s.outcomeR) || s.outcomeR >= 0) return null;
    if (typeof s.mfeR !== 'number' || !Number.isFinite(s.mfeR) || s.mfeR >= IMMEDIATE_STOP_MAX_PEAK_R) return null;
    const summary = [s.symbol, s.direction, s.playbook, s.regime, s.session].map(part => part ?? '').join(' ');
    const match = matchContext(words, summary);
    if (match.score === 0) return null;
    const meta = [s.symbol.toUpperCase(), s.direction, s.regime, s.session].filter(Boolean).join(' · ');
    const text = `Immediate stop-out (${meta}): ${s.outcomeR.toFixed(2)}R with peak MFE ${s.mfeR.toFixed(2)}R (<0.3R)${s.playbook ? ` [${s.playbook}]` : ''} — verify location & invalidation before entering.`;
    const at = typeof s.closedAtMs === 'number' && Number.isFinite(s.closedAtMs) ? new Date(s.closedAtMs).toISOString() : '';
    return { id: s.id || `stopout:${idx}`, kind: 'immediate_stop_out', ...match, text, at };
};

/**
 * At most `maxItems` warnings, 2 unless told otherwise. They change every turn, so they belong at the end of the prompt:
 * at the start they would undo the provider's prompt cache.
 */
export const selectFailureEpisodes = (input: FailureEpisodeRecallInput): FailureEpisodeRecallResult => {
    const none: FailureEpisodeRecallResult = { items: [], promptTailBlock: '' };
    const maxItems = Math.max(0, Math.min(4, input.maxItems ?? 2));
    const words = contextWords(input);
    if (maxItems === 0 || !words) return none;

    const warnings = [
        ...(input.declines ?? []).map((d, idx) => declineWarning(d, idx, words)),
        ...(input.immediateStopOuts ?? []).map((s, idx) => stopOutWarning(s, idx, words)),
    ];
    const scored: FailureEpisodeItem[] = [];
    const seen = new Set<string>();
    for (const warning of warnings) {
        if (!warning || seen.has(warning.text.toLowerCase())) continue;
        seen.add(warning.text.toLowerCase());
        scored.push(warning);
    }

    scored.sort((a, b) =>
        b.score - a.score
        || b.at.localeCompare(a.at)
        || a.id.localeCompare(b.id));

    const items = scored.slice(0, maxItems);
    if (items.length === 0) return none;

    const promptTailBlock = [
        '<failure_warnings>',
        '[FAILURE EPISODES — recent rejections & immediate stop-outs matching this context; verify before repeating]',
        ...items.map(item => `- ${item.text}`),
        '</failure_warnings>',
    ].join('\n');

    return { items, promptTailBlock };
};
