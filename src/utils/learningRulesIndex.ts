import type { LearningRule } from '../types/learning';

/** The learned rules as a short list for the prompt, each with whether it came from a win or a loss. */
export const buildLearningRulesIndex = (rules: readonly LearningRule[] | undefined, limit: number): string => {
    if (!rules || rules.length === 0 || limit <= 0) return '';
    const rows = rules
        .filter(r => r.status !== 'retired')
        .filter(r => (r.when ?? '').trim() && (r.action ?? '').trim())
        // The newest first, because space is limited.
        .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0))
        .slice(0, Math.floor(limit))
        .map(r => {
            const coin = r.coin ? `${r.coin} · ` : '';
            const source = r.outcome === 'LOSS' ? ' · learned from a loss'
                : r.outcome === 'WIN' ? ' · learned from a win' : '';
            return `- ${coin}When ${r.when.trim()} → ${r.action.trim()}${source}`;
        });
    if (rows.length === 0) return '';
    return `## Rules learned from this journal\n${rows.join('\n')}`;
};
