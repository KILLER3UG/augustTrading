/**
 * Finds skills that fit the market right now, such as a skill for the London session on BTC. The author says when a skill fits
 * in the head of its `SKILL.md`, with `regimes`, `sessions`, `symbols` and `conditions`.
 *
 * The model only gets the advice to open the skill, never its text.
 */

import type { SkillStatus } from './skillStatus';

const TRIGGER_KEYS = ['regimes', 'sessions', 'symbols', 'conditions'] as const;
type SkillTriggers = Record<typeof TRIGGER_KEYS[number], string[]>;

const MAX_MATCHES = 2;
/** 0.05% per funding period, for longs or shorts. */
const EXTREME_FUNDING = 0.0005;
const DRAWDOWN_COOLDOWN_PCT = 1.5;

export interface SkillRoutingCandidate {
    slug: string;
    name?: string;
    description?: string;
    content: string;
    status?: SkillStatus;
    formatIssues?: readonly string[];
}

interface SkillRoutingContext {
    symbol?: string | null;
    /** Without it, the session comes from `nowMs`. */
    session?: string | null;
    nowMs?: number;
    regime?: string | null;
    fundingRate?: number | null;
    dailyDrawdownPct?: number | null;
    killSwitchActive?: boolean | null;
    maxItems?: number;
}

interface RoutedSkillMatch {
    slug: string;
    /** What fits, such as `session=London`. */
    matchedDimensions: string[];
    score: number;
}

const unquote = (raw: string): string => {
    const text = raw.trim();
    return /^"[^]*"$|^'[^]*'$/.test(text) ? text.slice(1, -1).trim() : text;
};
const withoutComment = (text: string): string => text.replace(/\s+#.*$/, '');
const indentOf = (line: string): number => line.search(/[^ \t]|$/);

/** Reads `[a, b]` or `a, b`. */
const readInlineList = (raw: string): string[] => {
    const text = raw.trim();
    const inner = text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text;
    return inner.split(',').map(unquote);
};

/** Reads the `- a` lines under a key. */
const readBlockList = (lines: string[], keyIndent: number): string[] => {
    const values: string[] = [];
    for (const line of lines) {
        const item = /^-\s*(.+)$/.exec(line.trim());
        if (!item || indentOf(line) < keyIndent) break;
        values.push(unquote(withoutComment(item[1])));
    }
    return values;
};

/** Adds the triggers whose keys are at this indent. */
const readTriggers = (lines: string[], indent: number, triggers: SkillTriggers): void => {
    lines.forEach((line, i) => {
        const field = indentOf(line) === indent ? /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim()) : null;
        const key = TRIGGER_KEYS.find(k => k === field?.[1].toLowerCase());
        if (!field || !key) return;
        const value = withoutComment(field[2]).trim();
        triggers[key].push(...(value ? readInlineList(value) : readBlockList(lines.slice(i + 1), indent)));
    });
};

/** The triggers in the head of a skill. They can also be under `metadata:`. */
export const parseSkillTriggers = (content: string): SkillTriggers => {
    const triggers: SkillTriggers = { regimes: [], sessions: [], symbols: [], conditions: [] };
    const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content || '')?.[1];
    if (head === undefined) return triggers;
    const lines = head.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith('#'));
    readTriggers(lines, 0, triggers);
    const metadataAt = lines.findIndex(line => /^metadata\s*:\s*(?:#.*)?$/i.test(line.trimEnd()));
    if (metadataAt >= 0) {
        const after = lines.slice(metadataAt + 1);
        const end = after.findIndex(line => indentOf(line) === 0);
        const nested = end < 0 ? after : after.slice(0, end);
        if (nested.length > 0) readTriggers(nested, indentOf(nested[0]), triggers);
    }
    for (const key of TRIGGER_KEYS) triggers[key] = [...new Set(triggers[key].map(v => v.trim()).filter(Boolean))];
    return triggers;
};

const REGIME_NAMES = new Map([['ranging', 'range'], ['trending', 'trend'], ['choppy', 'chop']]);

/** `trend:strong` counts as `trend`. */
const normalizeRegime = (raw: string | null | undefined): string => {
    const regime = typeof raw === 'string' ? raw.trim().toLowerCase().split(':')[0].trim() : '';
    return REGIME_NAMES.get(regime) ?? regime;
};

const SESSION_LABELS = new Map([['asia', 'Asia'], ['london', 'London'], ['newyork', 'NewYork'], ['late', 'Late']]);

const normalizeSession = (raw: string | null | undefined): string => {
    const session = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[\s_-]+/g, '') : '';
    return session === 'ny' ? 'newyork' : session;
};

const sessionAt = (ms: number): string => {
    const hour = new Date(ms).getUTCHours();
    return hour < 7 ? 'asia' : hour < 13 ? 'london' : hour < 20 ? 'newyork' : 'late';
};

/** All ways to write a coin: `BTC/USDT` gives `BTCUSDT` and `BTC`. */
const symbolForms = (raw: string | null | undefined): string[] => {
    const symbol = typeof raw === 'string' ? raw.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
    if (!symbol) return [];
    const quote = ['USDT', 'USDC', 'BUSD', 'PERP'].find(q => symbol.length > q.length && symbol.endsWith(q));
    return quote ? [symbol, symbol.slice(0, -quote.length)] : [symbol];
};

const normalizeCondition = (raw: string): string => raw.trim().toLowerCase().replace(/[\s-]+/g, '_');

const activeConditions = (ctx: SkillRoutingContext, regime: string): Set<string> => {
    const funding = Number.isFinite(ctx.fundingRate) ? ctx.fundingRate as number : 0;
    const drawdown = Number.isFinite(ctx.dailyDrawdownPct) ? ctx.dailyDrawdownPct as number : 0;
    const conditions = new Set<string>();
    if (Math.abs(funding) >= EXTREME_FUNDING) conditions.add('extreme_funding').add(funding > 0 ? 'positive_funding' : 'negative_funding');
    if (drawdown >= DRAWDOWN_COOLDOWN_PCT) conditions.add('drawdown').add('drawdown_cooldown');
    if (ctx.killSwitchActive === true) conditions.add('kill_switch');
    if (regime === 'chop' || regime === 'range') conditions.add('chop');
    return conditions;
};

/** The market now, in the same words as the triggers. */
interface Market {
    regime: string;
    session: string;
    symbols: string[];
    conditions: Set<string>;
}

const readMarket = (ctx: SkillRoutingContext): Market => {
    const regime = normalizeRegime(ctx.regime);
    const session = normalizeSession(ctx.session) || (Number.isFinite(ctx.nowMs) ? sessionAt(ctx.nowMs as number) : '');
    return { regime, session, symbols: symbolForms(ctx.symbol), conditions: activeConditions(ctx, regime) };
};

/** What fits, or null when one kind of trigger does not. Within one kind, one fitting value is enough. */
const matchTriggers = (triggers: SkillTriggers, market: Market): string[] | null => {
    const symbol = triggers.symbols.find(s => symbolForms(s).some(form => market.symbols.includes(form)));
    const condition = triggers.conditions.map(normalizeCondition).find(c => market.conditions.has(c));
    const checks: Array<[wanted: string[], fits: string | false | undefined]> = [
        [triggers.regimes, !!market.regime && triggers.regimes.some(r => normalizeRegime(r) === market.regime) && `regime=${market.regime}`],
        [triggers.sessions, !!market.session && triggers.sessions.some(s => normalizeSession(s) === market.session)
            && `session=${SESSION_LABELS.get(market.session) ?? market.session}`],
        [triggers.symbols, symbol && `symbol=${symbol.toUpperCase()}`],
        [triggers.conditions, condition && `condition=${condition}`],
    ];
    const used = checks.filter(([wanted]) => wanted.length > 0).map(([, fits]) => fits);
    return used.length > 0 && used.every(fits => !!fits) ? used as string[] : null;
};

/** The skills that fit best, at most two, and the advice for the end of the prompt. Skills without triggers never match. */
export const routeSkillsForContext = (
    candidates: readonly SkillRoutingCandidate[], ctx: SkillRoutingContext,
): { matches: RoutedSkillMatch[]; promptTailBlock: string } => {
    const maxItems = Math.min(MAX_MATCHES, Math.max(0, ctx.maxItems ?? MAX_MATCHES));
    const market = readMarket(ctx);
    const matches = candidates.flatMap(({ slug, status, formatIssues, content }): RoutedSkillMatch[] => {
        if (!slug || status === 'archived' || status === 'stale' || formatIssues?.length) return [];
        const matchedDimensions = matchTriggers(parseSkillTriggers(content), market);
        return matchedDimensions
            ? [{ slug, matchedDimensions, score: matchedDimensions.length * 10 + (status === 'verified' ? 3 : 2) }]
            : [];
    }).sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug)).slice(0, maxItems);
    return {
        matches,
        promptTailBlock: matches
            .map(m => `Matched playbook for current tape (${m.matchedDimensions.join(', ')}): call skill_view("${m.slug}") before sizing.`)
            .join('\n'),
    };
};
