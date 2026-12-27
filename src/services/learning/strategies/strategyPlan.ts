/**
 * A trade plan with a name, which skills can point to instead of each repeating the same entry and stop. It is saved as a
 * Markdown file in the notebook.
 *
 * The fields are free text, such as "above the high of the reclaim candle": August cannot check an exact price the model
 * writes here.
 */

export type StrategyStatus = 'draft' | 'active' | 'retired';

/** Without an entry and an invalidation it is not a plan, and it is not saved. */
export interface StrategyMeta {
    status: StrategyStatus;
    name: string;
    description?: string;
    entry: string;
    /** What would show that the idea was wrong. */
    invalidation: string;
    stop?: string;
    target?: string;
    sizing?: string;
    /** What must be true before the plan may be traded. */
    conditions?: string[];
    /** When the plan applies. */
    coin?: string;
    direction?: string;
    family?: string;
    timeframe?: string;
    /** How its trades ended. The model never fills these in. */
    wins?: number;
    losses?: number;
    createdAt: string;
    modifiedAt?: string;
}

const LIST_PREFIX = '- ';
const pickList = (raw: string | undefined, cap = 8): string[] | undefined => {
    if (!raw) return undefined;
    const items = raw.split('\n')
        .map(l => l.trim())
        .filter(l => l.startsWith(LIST_PREFIX))
        .map(l => l.slice(LIST_PREFIX.length))
        .filter(Boolean)
        .slice(0, cap);
    return items.length ? items : undefined;
};

const listLine = (items: string[] | undefined): string =>
    (items ?? [])
        // A line break here would start a new field, and could replace the invalidation.
        .map(i => `  ${LIST_PREFIX}${i.replace(/\s*[\r\n]+\s*/g, ' ').trim()}`)
        .join('\n');

const countOf = (raw: string | undefined): number | undefined =>
    raw !== undefined && Number.isFinite(Number(raw)) ? Number(raw) : undefined;

const readFields = (lines: readonly string[], end: number): Record<string, string> => {
    const fm: Record<string, string> = {};
    for (let i = 1; i < end; i++) {
        const line = lines[i];
        // "key:|" opens a list: the indented lines below belong to it.
        const openKey = line.match(/^([A-Za-z]+):\|\s*$/);
        if (openKey) {
            const collected: string[] = [];
            let j = i + 1;
            while (j < end && /^\s+\S/.test(lines[j])) {
                collected.push(lines[j].trim());
                j++;
            }
            fm[openKey[1]] = collected.join('\n');
            i = j - 1;
            continue;
        }
        const at = line.indexOf(':');
        if (at > 0) fm[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
    return fm;
};

/** Null when the file is not a usable plan. */
export const parseStrategyMarkdown = (content: string): StrategyMeta | null => {
    const lines = content.split('\n');
    if (!lines[0]?.startsWith('---')) return null;
    const end = lines.indexOf('---', 1);
    if (end < 0) return null;
    const fm = readFields(lines, end);
    const entry = fm.entry ?? '';
    const invalidation = fm.invalidation ?? '';
    if (!entry || !invalidation) return null;
    const name = fm.name || entry.slice(0, 48);
    return {
        // Anything else counts as a draft, so a plan never turns active by accident.
        status: fm.status === 'active' || fm.status === 'retired' ? fm.status : 'draft',
        name,
        description: fm.description || undefined,
        entry,
        invalidation,
        stop: fm.stop || undefined,
        target: fm.target || undefined,
        sizing: fm.sizing || undefined,
        conditions: pickList(fm.conditions),
        coin: fm.coin || undefined,
        direction: fm.direction || undefined,
        family: fm.family || undefined,
        timeframe: fm.timeframe || undefined,
        wins: countOf(fm.wins),
        losses: countOf(fm.losses),
        createdAt: fm.created || new Date().toISOString(),
        modifiedAt: fm.modified || undefined,
    };
};

export const serializeStrategy = (meta: StrategyMeta): string => {
    const fm: string[] = [
        `status: ${meta.status}`,
        `name: ${meta.name}`,
        meta.description ? `description: ${meta.description}` : '',
        `entry: ${meta.entry}`,
        `invalidation: ${meta.invalidation}`,
        meta.stop ? `stop: ${meta.stop}` : '',
        meta.target ? `target: ${meta.target}` : '',
        meta.sizing ? `sizing: ${meta.sizing}` : '',
        meta.conditions?.length ? `conditions:|\n${listLine(meta.conditions)}` : '',
        meta.coin ? `coin: ${meta.coin}` : '',
        meta.direction ? `direction: ${meta.direction}` : '',
        meta.family ? `family: ${meta.family}` : '',
        meta.timeframe ? `timeframe: ${meta.timeframe}` : '',
        typeof meta.wins === 'number' ? `wins: ${meta.wins}` : '',
        typeof meta.losses === 'number' ? `losses: ${meta.losses}` : '',
        `created: ${meta.createdAt}`,
        meta.modifiedAt ? `modified: ${meta.modifiedAt}` : '',
    ].filter(Boolean);
    const body = [
        `# ${meta.name}`,
        '',
        meta.description || '',
        '',
        '**Entry**', meta.entry,
        '',
        '**Invalidation**', meta.invalidation,
        meta.stop ? `\n**Stop** ${meta.stop}` : '',
        meta.target ? `\n**Target** ${meta.target}` : '',
        meta.sizing ? `\n**Size** ${meta.sizing}` : '',
        meta.conditions?.length ? `\n**Requires**\n${meta.conditions.map(c => `- ${c}`).join('\n')}` : '',
        '',
    ].join('\n');
    return `---\n${fm.join('\n')}\n---\n\n${body}`;
};

/** The plan's file name without ".md". */
export const strategySlug = (name: string): string =>
    name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'strategy';
