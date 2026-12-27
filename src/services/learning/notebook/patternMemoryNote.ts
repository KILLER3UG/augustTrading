/** Writes `profile/pattern-memory.md`: the long summary of how the trader does, made by a model, as a tidy document. */

import { TradeOutcome, type LoggedTrade } from '../../../types';
import { isMeaningfulLabel } from '../../../utils/meaningfulLabel';
import { isRealClosedTrade } from './closedTrades';
import { upsertHarnessFileUnlocked } from './notebookFiles';
import { findFolderByName } from './notebookState';
import { withNotebookWriteLock } from './saveNotebook';

const HEADINGS = [
    'Executive Summary',
    'Missed Win Analysis',
    'Extended SL Zone Breach Analysis',
    'Pattern Family Performance',
    'Confidence Calibration',
    'Winning Patterns',
    'Failure Patterns',
    'Behavioral Biases',
    'Statistical Tendencies',
    'Actionable Rules',
    'Conclusion',
];
/** These stay even when they are empty. */
const ALWAYS_KEPT = new Set(['executive summary', 'actionable rules', 'conclusion']);
const EMPTY_TEXT = /^(none\.?|n\/a\.?|n\/a|na\.?|not applicable\.?|no data\.?|nothing to report\.?|no missed wins?\.?|no breaches?\.?|-|—|–|\(none\))?\s*$/i;

interface PatternMemoryStats {
    closed: number;
    wins: number;
    losses: number;
}

export const patternMemoryStatsFromTrades = (trades: LoggedTrade[]): PatternMemoryStats => {
    const closed = trades.filter(isRealClosedTrade);
    const wins = closed.filter(t => t.outcome === TradeOutcome.WIN).length;
    return { closed: closed.length, wins, losses: closed.length - wins };
};

const headerText = (stats?: PatternMemoryStats): string => [
    '# Pattern Memory',
    '> Human synthesis — not injected into analyses. Live loop: `skills/` and `rules/recurring-mistakes.md`.',
    '',
    ...(stats && stats.closed > 0 ? [
        `- **Closed trades:** ${stats.closed} (${stats.wins} win / ${stats.losses} loss)`,
        `- **Win rate:** ${Math.round((stats.wins / stats.closed) * 100)}%`,
    ] : []),
    `- **Updated:** ${new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`,
    '',
    'See also: `skills/` (documents the desk writes and reads) and `rules/recurring-mistakes.md` (loss clusters).',
    '',
].join('\n');

/** Removes a header from an earlier version. */
const withoutHeader = (text: string): string => text.trim()
    .replace(/^#\s+pattern memory\b[^\n]*\n+/i, '')
    .replace(/^(>\s.*\n)+/, '')
    .replace(/^(-\s+\*\*[^*]+\*\*:.*\n)+/, '')
    .replace(/^see also:.*\n+/i, '')
    .trim();

/** Turns a line that holds only a known title, however the model wrote it, into a real heading. */
const asHeading = (line: string): string => {
    const text = line
        .replace(/^[#\s>*_\-`]+/, '')
        .replace(/[*_]/g, '')
        .replace(/^[^\w]+/, '')
        .trim()
        .toLowerCase();
    const heading = HEADINGS.find(h => text === h.toLowerCase() || text.startsWith(`${h.toLowerCase()}:`));
    return heading && text.length <= heading.length + 8 ? `## ${heading}` : line;
};

/** Removes sections without content, such as "N/A" or "None". */
const withoutEmptySections = (markdown: string): string => {
    const sections: { heading: string | null; lines: string[] }[] = [{ heading: null, lines: [] }];
    for (const line of markdown.split('\n')) {
        const heading = line.match(/^##\s+(.+)\s*$/)?.[1];
        if (heading) sections.push({ heading, lines: [] });
        else sections[sections.length - 1].lines.push(line);
    }
    return sections
        .filter(({ heading, lines }) => {
            const body = lines.join('\n').trim();
            if (!heading) return body !== '';
            return ALWAYS_KEPT.has(heading.toLowerCase()) || (isMeaningfulLabel(heading) && !EMPTY_TEXT.test(body));
        })
        .map(({ heading, lines }) => heading ? `## ${heading}\n${lines.join('\n')}`.trimEnd() : lines.join('\n').trim())
        .join('\n\n')
        .trim();
};

/** The summary as a document with a header and headings. Without a summary, it says what is needed for one. */
export const toPatternMemoryMarkdown = (summary: string | null | undefined, stats?: PatternMemoryStats): string => {
    const header = headerText(stats);
    if (!summary?.trim()) return `${header}Log more trades to generate a performance synthesis.\n`;
    return `${header}${withoutEmptySections(withoutHeader(summary).split('\n').map(asHeading).join('\n'))}\n`;
};

export const syncPatternMemory = (
    summary: string | null | undefined,
    username: string,
    trades?: LoggedTrade[],
): Promise<void> => withNotebookWriteLock(async () => {
    const folder = findFolderByName('profile');
    if (!folder) return;
    const stats = trades ? patternMemoryStatsFromTrades(trades) : undefined;
    await upsertHarnessFileUnlocked(folder, 'pattern-memory.md', toPatternMemoryMarkdown(summary, stats), username);
});
