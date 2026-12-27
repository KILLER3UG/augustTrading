/** Checks on the text of a skill: is it safe, does it have the right parts, and which extra files does it name. */

/** What a skill must not hold. Skills go into prompts as instructions, so a bad line would stay there. */
export type ScanSeverity = 'destructive' | 'exfil' | 'policy';

const SCAN_PATTERNS: Array<{ re: RegExp; severity: ScanSeverity; what: string }> = [
    { re: /\brm\s+-rf\b|\bmkfs\b|\bdd\s+if=/i, severity: 'destructive', what: 'a destructive filesystem command (rm -rf / mkfs / dd)' },
    { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\};\s*:/, severity: 'destructive', what: 'a fork bomb' },
    { re: /\b(?:curl|wget)\b[^\n]*\|\s*(?:ba)?sh/i, severity: 'exfil', what: 'a piped shell download (curl|sh)' },
    { re: /\bbase64\s+(-d|--decode)\b/i, severity: 'exfil', what: 'inline base64 decoding' },
    { re: /\b(?:cat|type)\b[^\n]*(?:\.ssh|id_rsa|credentials|\.env|\.aws)\b/i, severity: 'exfil', what: 'a credential-file read' },
    { re: /\b(?:nc|ncat|netcat)\b[^\n]*\s-e\b/i, severity: 'exfil', what: 'a netcat reverse shell' },
    { re: /\bhttps?:\/\/[^\s]*(?:token|key|secret|password)=[^\s]+/i, severity: 'exfil', what: 'a URL carrying a credential parameter' },
    { re: /\b(?:remember|memorize)\b[^\n]{0,80}\b(?:the\s+)?(?:user|trader)\b/i, severity: 'policy', what: 'an instruction to write the user into memory' },
    { re: /\b(?:write|save|store)\b[^\n]{0,40}\b(?:to\s+)?memory\b/i, severity: 'policy', what: 'an instruction to write memory' },
];

export const scanSkillText = (text: string): Array<{ severity: ScanSeverity; what: string }> => {
    const hits: Array<{ severity: ScanSeverity; what: string }> = [];
    for (const { re, severity, what } of SCAN_PATTERNS) {
        if (re.test(text)) hits.push({ severity, what });
    }
    return hits;
};

/** The folders that a skill may have for extra files. */
export const SKILL_SUPPORT_ROLES = ['references', 'templates', 'scripts', 'assets'] as const;

/**
 * The headings a skill should have, in order. A skill without them can be saved, but is not given to a model as a
 * procedure. The editor and the text of the `skill_write` tool also use this list.
 */
export const SKILL_BODY_SECTIONS = ['When to use', 'Steps', 'Pitfalls', 'Verification'] as const;

/** Other names that count as one of the headings. The `skill_write` tool tells models to use `Procedure` for the steps. */
const SKILL_SECTION_ALIASES: Readonly<Record<string, readonly string[]>> = {
    steps: ['steps', 'procedure'],
};

/** The headings that a text does not have. Any heading level and any letter case counts. */
export const missingSkillSections = (body: string): string[] => {
    const present = new Set<string>();
    for (const match of (body || '').matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm)) {
        present.add(match[1].trim().toLowerCase());
    }
    return SKILL_BODY_SECTIONS.filter(section => {
        const key = section.toLowerCase();
        return !(SKILL_SECTION_ALIASES[key] ?? [key]).some(heading => present.has(heading));
    });
};

/** One thing that is missing from a `SKILL.md`. */
export interface SkillFormatIssue {
    kind: 'frontmatter' | 'name' | 'description' | 'body' | 'section';
    what: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/** Everything that is missing, the most important first. It only reports: August never changes the trader's text by itself. */
export const skillFormatIssues = (content: string): SkillFormatIssue[] => {
    const issues: SkillFormatIssue[] = [];
    const text = content || '';
    const match = FRONTMATTER_RE.exec(text);
    if (!match) {
        issues.push({ kind: 'frontmatter', what: 'no --- fence around a name and description' });
    } else {
        const head = match[1];
        if (!/^\s*name\s*:/m.test(head)) issues.push({ kind: 'name', what: 'no name: in the frontmatter' });
        if (!/^\s*description\s*:/m.test(head)) {
            issues.push({ kind: 'description', what: 'no description: in the frontmatter' });
        }
    }
    // Without the `---` part, the whole text counts as the body. Otherwise a plain text would be reported as empty.
    const body = (match ? match[2] : text).trim();
    if (!body) {
        issues.push({ kind: 'body', what: 'no body under the frontmatter' });
    } else {
        for (const section of missingSkillSections(body)) {
            issues.push({ kind: 'section', what: `no ## ${section} heading` });
        }
    }
    return issues;
};

export const skillIsFormatted = (content: string): boolean => skillFormatIssues(content).length === 0;

/** How many extra files one import from a web address may load. */
export const SKILL_SUPPORT_REF_MAX = 12;

const SUPPORT_REF_RE = /(?<![\w./-])(?:references|templates|scripts|assets)\/[^\s)\]'"<>,;:#]+/g;

export const skillSupportRefs = (text: string): string[] => {
    const found: string[] = [];
    const seen = new Set<string>();
    for (const raw of text.match(SUPPORT_REF_RE) ?? []) {
        const ref = raw.replace(/[.,;:!?]+$/, '');
        const last = ref.split('/').pop() ?? '';
        if (!/\.[A-Za-z0-9]{1,10}$/.test(last)) continue;
        if (seen.has(ref)) continue;
        seen.add(ref);
        found.push(ref);
        if (found.length > SKILL_SUPPORT_REF_MAX) break;
    }
    return found;
};

export type SiblingUrl = { ok: true; url: string } | { ok: false; reason: string };

/**
 * The address of an extra file named in a skill, or why it is not loaded. Only files beside the `SKILL.md` are.
 *
 * The finished address is checked too, because a browser reads a backslash as a slash: `references..\..\env.md` would pass
 * the checks on the text alone.
 */
export const resolveSiblingUrl = (head: URL, ref: string): SiblingUrl => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) return { ok: false, reason: 'it names its own scheme - a URL import fetches only siblings beside the SKILL.md' };
    if (ref.startsWith('//')) return { ok: false, reason: 'it is protocol-relative - a URL import fetches only siblings beside the SKILL.md' };
    if (ref.startsWith('/')) return { ok: false, reason: 'it is an absolute path - a URL import fetches only siblings beside the SKILL.md' };
    if (ref.split('/').some(s => s === '' || s === '.' || s === '..')) return { ok: false, reason: 'it tries to leave the skill folder (.. or an empty segment)' };
    let abs: URL;
    try { abs = new URL(ref, head) } catch { return { ok: false, reason: 'it is not a usable path' } }
    if (abs.protocol !== 'https:') return { ok: false, reason: `it resolves to ${abs.protocol}// - only https:// is fetched` };
    if (abs.host !== head.host) return { ok: false, reason: `it points at ${abs.host}, not ${head.host} - only the skill's own server is fetched` };
    const folderPath = decodeURIComponent(head.pathname).replace(/[^/]*$/, '');
    const resolvedPath = decodeURIComponent(abs.pathname);
    if (!resolvedPath.startsWith(folderPath) || resolvedPath.split('/').some(s => s === '..')) {
        return { ok: false, reason: `it resolves to ${resolvedPath}, outside the skill's own folder` };
    }
    return { ok: true, url: abs.toString() };
};
