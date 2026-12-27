/**
 * References and commands in the message box. `@#D1` points at a drawing, `@4h` at a timeframe, `@skill:name` at a
 * skill and `@plan:id` at a plan. They tell the model where to look first. A command such as `/brief` turns into a full
 * instruction.
 */

export interface ComposerRefs {
    shapes: string[];
    timeframes: string[];
    skills: string[];
    plans: string[];
}

export interface ParsedComposerInput {
    /** The message without the references. */
    cleaned: string;
    refs: ComposerRefs;
}

const SHAPE_RE = /@#D\d+/g;
const TF_RE = /@(?:\d{1,2}m|\d{1,2}h|\d{1,2}d|1D)\b/g;
const SKILL_RE = /@skill:[a-z0-9][a-z0-9-]*/g;
const PLAN_RE = /@plan:[A-Za-z0-9_-]+/g;

const matchesOf = (text: string, re: RegExp): string[] => {
    const out: string[] = [];
    for (const m of text.match(re) ?? []) out.push(m);
    return [...new Set(out)];
};

/** Unknown words after an `@` stay in the message. */
export const parseComposerRefs = (text: string): ParsedComposerInput => {
    const refs: ComposerRefs = {
        shapes: matchesOf(text, SHAPE_RE).map(s => s.slice(1)),
        timeframes: matchesOf(text, TF_RE).map(s => s.slice(1)),
        skills: matchesOf(text, SKILL_RE).map(s => s.slice(7)),
        plans: matchesOf(text, PLAN_RE).map(s => s.slice(6)),
    };
    let cleaned = text;
    for (const token of [...refs.shapes.map(s => `@${s}`), ...refs.timeframes.map(t => `@${t}`), ...refs.skills.map(s => `@skill:${s}`), ...refs.plans.map(p => `@plan:${p}`)]) {
        cleaned = cleaned.split(`${token}`).join('');
    }
    return { cleaned: cleaned.replace(/\s{2,}/g, ' ').trim(), refs };
};

/** Empty without references. */
export const focusLineForRefs = (refs: ComposerRefs): string => {
    const parts: string[] = [];
    if (refs.shapes.length > 0) parts.push(`shapes ${refs.shapes.join(' ')}`);
    if (refs.timeframes.length > 0) parts.push(`timeframes ${refs.timeframes.join(' ')}`);
    if (refs.skills.length > 0) parts.push(`skills ${refs.skills.map(s => `\`${s}\``).join(' ')} (open each with skill_view before applying)`);
    if (refs.plans.length > 0) parts.push(`plans ${refs.plans.join(' ')}`);
    return parts.length > 0 ? `[TRADER FOCUS — prioritize: ${parts.join(' · ')}]` : '';
};

export const SLASH_TEMPLATES = ['plan', 'context', 'doctor', 'dream', 'compact', 'brief', 'audit', 'scan', 'handoff'] as const;
export type SlashTemplate = (typeof SLASH_TEMPLATES)[number];

export interface SlashCommandSuggestion {
    command: SlashTemplate;
    usage: string;
    description: string;
}

export const SLASH_COMMAND_SUGGESTIONS: readonly SlashCommandSuggestion[] = [
    { command: 'plan', usage: '/plan <request>', description: 'Plan read-only: no orders, watches or memory writes this turn' },
    { command: 'context', usage: '/context', description: 'Inspect session token breakdown & compaction headroom' },
    { command: 'doctor', usage: '/doctor', description: 'Run 6-subsystem harness health diagnostics' },
    { command: 'dream', usage: '/dream', description: 'Consolidate curated memory files (0 LLM tokens)' },
    { command: 'compact', usage: '/compact [focus]', description: 'Compress older turns into an in-place checkpoint (0 LLM tokens)' },
    { command: 'brief', usage: '/brief [focus]', description: 'Structured multi-TF desk brief on active symbol' },
    { command: 'audit', usage: '/audit [focus]', description: 'Counter-thesis check on every drawn #D shape' },
    { command: 'scan', usage: '/scan [symbols]', description: 'Run multi-TF confluence scan across watchlist' },
    { command: 'handoff', usage: '/handoff', description: 'Mint a fresh session with a compact checkpoint' },
];

/** `/plan <request>` runs one turn that changes nothing. `/plan` alone is still being typed and isn't sent. */
export type PlanSlashAction =
    | { action: 'run'; request: string }
    | { action: 'empty' };

export const parsePlanSlashArgs = (rest: string): PlanSlashAction => {
    const request = (rest ?? '').trim();
    return request ? { action: 'run', request } : { action: 'empty' };
};

/** Enter must not send it yet. */
export const isIncompleteSlashCommand = (draft: string): boolean =>
    /^\/plan\s*$/i.test(draft.trim());

/** Only at the start of the message. */
export const slashTemplateOf = (text: string): SlashTemplate | null => {
    const m = /^\/(plan|context|compact|doctor|dream|brief|audit|scan|handoff)\b/i.exec(text.trim());
    return m ? (m[1].toLowerCase() as SlashTemplate) : null;
};

/** A command that August answers itself. It takes no picture, so an attached one waits for the next message. */
export const isLocalSlash = (text: string): boolean =>
    ['context', 'compact', 'doctor', 'dream', 'handoff'].includes(slashTemplateOf(text) ?? '');

export interface SlashSkillInvocation {
    slug: string;
    rest: string;
}

/** `/<skill> [text]` for an installed skill. Null for a built-in command, which goes first. */
export const parseSlashSkillInvocation = (
    text: string,
    availableSlugs: readonly string[],
): SlashSkillInvocation | null => {
    const trimmed = (text ?? '').trim();
    if (!trimmed.startsWith('/') || slashTemplateOf(trimmed)) return null;
    const m = /^\/([a-z0-9][a-z0-9-]*)(?:\s+([\s\S]*))?$/i.exec(trimmed);
    if (!m) return null;
    const wanted = m[1].toLowerCase();
    const matched = availableSlugs.find(s => s.trim().toLowerCase() === wanted);
    if (!matched) return null;
    return {
        slug: matched,
        rest: (m[2] ?? '').trim(),
    };
};

/** `/plan`, `/context`, `/doctor`, `/handoff` and `/dream` are handled elsewhere. */
export const expandSlashTemplate = (
    template: SlashTemplate,
    ctx: { symbol: string; interval: string },
    rest: string,
): string => {
    const tail = rest.trim();
    switch (template) {
        case 'brief':
            return `Give me a STRUCTURED desk brief on ${ctx.symbol} ${ctx.interval}: (1) trend read per timeframe from the packet, (2) nearest levels with distances, (3) funding/OI stance, (4) one sentence: is there a trade here now or WAIT${tail ? ` — focus: ${tail}` : ''}. Plan format if a trade exists.`;
        case 'audit':
            return `AUDIT my current chart setup on ${ctx.symbol} ${ctx.interval}: run the counter-thesis check on every #D shape on screen (strongest case against each), verify the levels against the tape, and flag anything whose invalidation has already broken.${tail ? ` Focus: ${tail}` : ''}`;
        case 'scan':
            return `Scan for confluence on my watchlist: run scan_confluence across the symbols I trade and rank what agrees across timeframes.${tail ? ` Symbols: ${tail}` : ''}`;
        case 'plan':
        case 'context':
        case 'compact':
        case 'doctor':
        case 'handoff':
        case 'dream':
            return tail || '';
    }
};
