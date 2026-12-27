/** How one insight is written to a file in the notebook, and read back. */

import type { AttributedInsight, MemoryFile } from '../../../types';
import { slugifyName } from '../notebook/notebookState';

const CATEGORIES: ReadonlyArray<AttributedInsight['category']> = ['global', 'coin', 'pattern', 'regime', 'family'];
/** Categories the notebook map links on, from a `coin: BTC` line in the text. */
const LINKED_CATEGORIES: ReadonlyArray<AttributedInsight['category']> = ['coin', 'family', 'regime'];
const MAX_FINGERPRINT_CHARS = 80;
const DEFAULT_QUALITY = 50;

/** The words of an insight without numbers and ids, so that the same lesson with a new amount counts as the same lesson. */
export const fingerprintOf = (text: string): string =>
    text
        .toLowerCase()
        .replace(/\b[\d,.]+(r|x|%|usd)?\b/g, ' ')
        .replace(/\b[\w-]*\d[\w-]*\b/g, ' ')
        .replace(/[^a-z\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_FINGERPRINT_CHARS)
        .trim() || 'unclassifiable';

export const insightFileName = ({ id }: AttributedInsight): string =>
    `${slugifyName(id.replace(/^insight-/, 'fact-')) || 'fact'}.md`;

const oneLine = (value: string): string => value.replace(/\n/g, ' ');

export const serializeInsight = (insight: AttributedInsight): string => {
    const { category, scope } = insight;
    const source = `distilled:${fingerprintOf(insight.insight)}`;
    return [
        '---',
        `id: ${oneLine(insight.id)}`,
        `source: ${source}`,
        `provider: ${oneLine(String(insight.sourceProvider))}`,
        `category: ${category}`,
        ...(scope ? [`scope: ${oneLine(scope)}`] : []),
        `quality: ${insight.qualityScore}`,
        `validated: ${insight.wasValidated}`,
        `used: ${insight.timesUsed}`,
        `helpful: ${insight.timesHelpful}`,
        `nothelpful: ${insight.timesNotHelpful ?? 0}`,
        `created: ${oneLine(insight.createdAt)}`,
        `trade: ${oneLine(insight.tradeId)}`,
        '---',
        '',
        `# Distilled lesson — ${source}`,
        ...(scope && LINKED_CATEGORIES.includes(category) ? [`${category}: ${scope}`] : []),
        '',
        insight.insight,
        '',
    ].join('\n');
};

/** Reads an insight file. Null when it is not one, or when it has no text. */
export const parseInsight = ({ content }: MemoryFile): AttributedInsight | null => {
    const header = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (!header) return null;
    const fields: Record<string, string> = {};
    for (const line of header[1].split('\n')) {
        const field = line.match(/^([a-zA-Z]+):\s*(.*)$/);
        if (field) fields[field[1]] = field[2].trim();
    }
    if (!fields.id || !fields.created) return null;
    const lines = content.slice(header[0].length).split('\n');
    const start = lines.findIndex(line => !/^(#\s.*|(coin|family|regime):\s.*|)$/.test(line.trim()));
    if (start < 0) return null;
    const quality = Number(fields.quality);
    return {
        id: fields.id,
        insight: lines.slice(start).join('\n').trim(),
        sourceProvider: fields.provider || 'unknown',
        category: CATEGORIES.find(c => c === fields.category) ?? 'global',
        scope: fields.scope,
        qualityScore: Number.isFinite(quality) ? quality : DEFAULT_QUALITY,
        wasValidated: fields.validated === 'true',
        timesUsed: Number(fields.used) || 0,
        timesHelpful: Number(fields.helpful) || 0,
        timesNotHelpful: Number(fields.nothelpful) || 0,
        createdAt: fields.created,
        tradeId: fields.trade || '',
    };
};
