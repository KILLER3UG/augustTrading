/**
 * compactionTemplateCore — strict trading-desk handoff summary template
 * ported from OpenCode's `SUMMARY_TEMPLATE` (`compaction.ts`).
 *
 * Enforces terse single-line bullets across trading-specific sections, forbids
 * restating static system instructions / AGENTS.md (injected fresh separately),
 * and preserves exact prices, invalidations, symbols, and unanswered questions.
 */

export const TRADING_COMPACTION_TEMPLATE = `You MUST use this exact format (omit sections only if "(none)"). Do not include <template> tags.
<template>
## Active Thesis
- [symbol, timeframe, directional bias or "no trade / waiting", in 1–2 concise lines]

## Key Levels & Invalidation
- [exact entry zone, invalidation/stop, targets, and liquidity/structure levels; or "(none)"]

## Verified Evidence
- [tool-verified facts: derivatives, order book, base rate/replay stats, session context; or "(none)"]

## Armed Watches & Signals
- [open signals, level watches, paper positions, or pending rules; or "(none)"]

## Open Questions
- [unanswered trader questions verbatim; do not repeat resolved items; or "(none)"]
</template>`;

export const TRADING_COMPACTION_RULES = `Rules:
- Keep every section terse: single-line bullets, no prose paragraphs or nested lists.
- Never restate system instructions, risk constitution, skill index, or AGENTS.md — the next turn receives them fresh.
- Preserve exact prices, R:R figures, symbols, timeframes, and signal/plan IDs.
- Carry forward only unresolved trader questions verbatim.
- Do not mention the compaction or summarization process itself.`;

/** Build the full compaction instruction prompt for LLM-assisted handoffs. */
export function buildTradingCompactionPrompt(focus?: string): string {
    const focusLine = focus?.trim()
        ? `\nTrader compaction focus: ${focus.trim()}`
        : '';
    return [
        'Summarize only what the trader and the desk actually established in this session.',
        TRADING_COMPACTION_TEMPLATE,
        TRADING_COMPACTION_RULES,
        focusLine,
    ].filter(Boolean).join('\n\n');
}

export interface DeterministicHandoffInput {
    readonly symbol?: string;
    readonly interval?: string;
    readonly thesis?: string;
    readonly levels?: readonly string[];
    readonly evidence?: readonly string[];
    readonly watches?: readonly string[];
    readonly openQuestions?: readonly string[];
}

/** Zero-LLM-token structured fallback using the exact same section grammar. */
export function formatDeterministicTradingHandoff(input: DeterministicHandoffInput): string {
    const lineOrNone = (items?: readonly string[]): string =>
        items && items.length > 0 ? items.map(i => `- ${i.trim()}`).join('\n') : '- (none)';
    const header = [input.symbol, input.interval].filter(Boolean).join(' ');
    const thesisLine = input.thesis?.trim()
        ? `- ${header ? `${header}: ` : ''}${input.thesis.trim()}`
        : '- (none)';
    return [
        '## Active Thesis',
        thesisLine,
        '',
        '## Key Levels & Invalidation',
        lineOrNone(input.levels),
        '',
        '## Verified Evidence',
        lineOrNone(input.evidence),
        '',
        '## Armed Watches & Signals',
        lineOrNone(input.watches),
        '',
        '## Open Questions',
        lineOrNone(input.openQuestions),
    ].join('\n');
}
