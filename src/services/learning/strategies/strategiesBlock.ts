/** The part of the prompt with the trader's own strategies. */
import { getEnabledStrategiesText } from '../../infrastructure/StrategyService';
import { listStrategies } from './strategyNotebook';
import type { StrategyMeta } from './strategyPlan';

const describeStrategy = (meta: StrategyMeta): string => [
    `STRATEGY "${meta.name}" (${meta.status})`,
    `  Entry: ${meta.entry}`,
    `  Invalidation: ${meta.invalidation}`,
    meta.stop ? `  Stop: ${meta.stop}` : '',
    meta.target ? `  Target: ${meta.target}` : '',
    meta.sizing ? `  Size: ${meta.sizing}` : '',
    meta.conditions?.length ? `  Requires: ${meta.conditions.join('; ')}` : '',
    typeof meta.wins === 'number' || typeof meta.losses === 'number'
        ? `  Record: ${meta.wins ?? 0}W/${meta.losses ?? 0}L`
        : '',
].filter(Boolean).join('\n');

/**
 * The active plans, and the uploaded books that are switched on. A draft is left out, because the trader has not approved
 * it. The section is there unless `enabled` is false.
 */
export const activeStrategiesBlock = (max = 3, opts: { enabled?: boolean } = {}): string => {
    if (opts.enabled === false) return '';
    const bookText = getEnabledStrategiesText();
    const bookBlock = bookText
        ? `**UPLOADED STRATEGY BOOKS** — the trader's own summarized books. Where a plan or a skill is silent, these decide.\n\n${bookText}`
        : '';
    const active = listStrategies().filter(s => s.status === 'active');
    if (active.length === 0) return bookBlock;
    const shown = active.slice(0, max);
    const lines = [
        `**ACTIVE STRATEGIES** (${active.length}) — named trade plans the trader has activated. A skill may reference one; when a skill's rule matches an active strategy, follow the strategy's levels and sizing.`,
        '',
        ...shown.map(describeStrategy),
    ];
    if (active.length > shown.length) {
        lines.push(`(+${active.length - shown.length} more)`);
    }
    return [lines.join('\n'), bookBlock].filter(Boolean).join('\n\n');
};
