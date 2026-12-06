/**
 * localStorageKeyAuditCore — the static half of "every raw key is either in a
 * backup list or explicitly ephemeral".
 *
 * The export sweep can only see keys it already knows about. This scanner finds
 * every `localStorage.setItem(...)` in `src/**`, resolves the common key shapes
 * (literal, template prefix, same-file const/function), and returns the ones
 * that are neither backed up nor allowlisted. Pure: source text in, findings
 * out — no storage, React, DOM or network.
 */

export interface LocalStorageKeySource {
    path: string;
    text: string;
}

export interface LocalStorageKeyFinding {
    path: string;
    /** The first argument as written, for an honest failure message. */
    expression: string;
    /** The resolved key/prefix, or null when the scanner cannot know it. */
    key: string | null;
    covered: boolean;
}

export interface LocalStorageKeyAuditOptions {
    /** `RAW_LOCAL_STORAGE_PREFIXES` + `Object.values(PREF_KEYS)`. */
    coveredPrefixes: readonly string[];
    /** Keys a raw writer owns for navigation/telemetry, never backed up. */
    ephemeralKeys: readonly string[];
    /** `PREF_KEYS` values, for `PREF_KEYS.CASUAL_CHAT_MODEL` arguments. */
    prefKeys?: Readonly<Record<string, string>>;
    /** Generic pass-through writers whose key is supplied by an owner. */
    skipPaths?: readonly string[];
}

export interface LocalStorageKeyAuditResult {
    findings: LocalStorageKeyFinding[];
    /** Expressions the scanner could not resolve (must be zero or explicit). */
    unresolved: LocalStorageKeyFinding[];
    /** Resolved keys that are neither backed up nor ephemeral. */
    uncovered: LocalStorageKeyFinding[];
}

const SET_ITEM = /(?:window\.)?localStorage\.setItem\s*\(/g;

const firstArgument = (text: string, openParen: number): string => {
    let depth = 0;
    let quote = '';
    let escaped = false;
    for (let i = openParen + 1; i < text.length; i += 1) {
        const ch = text[i];
        if (quote) {
            if (escaped) { escaped = false; continue; }
            if (ch === '\\') { escaped = true; continue; }
            if (ch === quote) { quote = ''; }
            continue;
        }
        if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
        if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
        if (ch === ')' || ch === ']' || ch === '}') {
            if (depth === 0) return text.slice(openParen + 1, i).trim();
            depth -= 1;
            continue;
        }
        if (ch === ',' && depth === 0) return text.slice(openParen + 1, i).trim();
    }
    return text.slice(openParen + 1).trim();
};

const literalPrefix = (
    expression: string,
    text?: string,
    prefKeys: Readonly<Record<string, string>> = {},
    depth = 0,
): string | null => {
    const s = expression.trim();
    const quoted = /^(['"])([\s\S]*?)\1/.exec(s);
    if (quoted) return quoted[2];
    const template = /^`([\s\S]*?)`/.exec(s);
    if (template) {
        const head = template[1].split('${')[0];
        if (head) return head;
        // A template that OPENS with an interpolation (`${TRADE_MODE_KEY}_…`,
        // `${DAY_LATCH_KEY_PREFIX}${user}`) names its prefix through a const.
        const first = /\$\{([A-Za-z_$][\w$]*)/.exec(template[1]);
        if (first && text && depth < 4) {
            return resolveExpression(first[1], text, prefKeys, depth + 1);
        }
        return null;
    }
    return null;
};

const readBalanced = (text: string, open: number, openCh: string, closeCh: string): string => {
    let depth = 0;
    let quote = '';
    let escaped = false;
    for (let i = open; i < text.length; i += 1) {
        const ch = text[i];
        if (quote) {
            if (escaped) { escaped = false; continue; }
            if (ch === '\\') { escaped = true; continue; }
            if (ch === quote) quote = '';
            continue;
        }
        if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
        if (ch === openCh) depth += 1;
        if (ch === closeCh) {
            depth -= 1;
            if (depth === 0) return text.slice(open, i + 1);
        }
    }
    return text.slice(open);
};

const readUntilSemicolon = (text: string, start: number): string => {
    let quote = '';
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
        const ch = text[i];
        if (quote) {
            if (escaped) { escaped = false; continue; }
            if (ch === '\\') { escaped = true; continue; }
            if (ch === quote) quote = '';
            continue;
        }
        if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
        if (ch === ';') return text.slice(start, i);
    }
    return text.slice(start, start + 900);
};

const definitionOf = (text: string, name: string): string | null => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const constAt = new RegExp(`\\b(?:const|let|var)\\s+${escaped}(?![A-Za-z0-9_$])\\s*(?::[^=]+)?=`).exec(text);
    if (constAt) {
        let start = (constAt.index ?? 0) + constAt[0].length;
        while (start < text.length && /\s/.test(text[start])) start += 1;
        const arrow = text.indexOf('=>', start);
        const semi = readUntilSemicolon(text, start);
        if (arrow >= 0 && arrow < start + semi.length) {
            let bodyStart = arrow + 2;
            while (bodyStart < text.length && /\s/.test(text[bodyStart])) bodyStart += 1;
            return text[bodyStart] === '{'
                ? readBalanced(text, bodyStart, '{', '}')
                : readUntilSemicolon(text, bodyStart);
        }
        return semi;
    }
    const fnAt = new RegExp(`\\bfunction\\s+${escaped}(?![A-Za-z0-9_$])\\s*\\(`).exec(text);
    if (fnAt) {
        const brace = text.indexOf('{', fnAt.index ?? 0);
        return brace >= 0 ? readBalanced(text, brace, '{', '}') : null;
    }
    return null;
};

const firstLiteralIn = (
    body: string,
    text: string,
    prefKeys: Readonly<Record<string, string>>,
    depth: number,
): string | null => {
    const all = [...body.matchAll(/`[\s\S]*?`|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g)].map(m => m[0]);
    // A template is the key shape; a quoted string in the same body is often a
    // fallback (`'default'`, `'last_active_user'`), so prefer the template.
    const chosen = all.find(literal => literal.startsWith('`')) ?? all[0];
    if (!chosen) return null;
    return literalPrefix(chosen, text, prefKeys, depth);
};

const resolveExpression = (
    raw: string,
    text: string,
    prefKeys: Readonly<Record<string, string>>,
    depth = 0,
): string | null => {
    if (depth > 5) return null;
    const expression = raw.trim();
    const literal = literalPrefix(expression, text, prefKeys, depth);
    if (literal) return literal;

    const pref = /^PREF_KEYS\.([A-Z0-9_]+)$/.exec(expression);
    if (pref) return prefKeys[pref[1]] ?? null;

    const call = /^([A-Za-z_$][\w$]*)\s*\(/.exec(expression);
    const identifier = /^[A-Za-z_$][\w$]*$/.test(expression) ? expression : null;
    const name = call?.[1] ?? identifier;
    if (!name) return null;
    const def = definitionOf(text, name);
    if (!def) return null;
    const fromDef = firstLiteralIn(def, text, prefKeys, depth + 1);
    if (fromDef) return fromDef;
    const callInDef = /^([A-Za-z_$][\w$]*)\s*\(/.exec(def.trim());
    return callInDef ? resolveExpression(callInDef[1], text, prefKeys, depth + 1) : null;
};

/** The same match the export sweep uses: exact key, `<prefix>_`, `<prefix>:`. */
export const localStorageKeyCoveredBy = (key: string, prefixes: readonly string[]): boolean =>
    prefixes.some(prefix =>
        key === prefix
        || key.startsWith(`${prefix}_`)
        || key.startsWith(`${prefix}:`)
        || (key.endsWith('_') && key.startsWith(prefix)));

export const auditLocalStorageKeys = (
    sources: readonly LocalStorageKeySource[],
    options: LocalStorageKeyAuditOptions,
): LocalStorageKeyAuditResult => {
    const skip = new Set(options.skipPaths ?? []);
    const findings: LocalStorageKeyFinding[] = [];
    for (const source of sources) {
        if (skip.has(source.path)) continue;
        for (const match of source.text.matchAll(SET_ITEM)) {
            const at = match.index ?? 0;
            const open = at + match[0].lastIndexOf('(');
            const expression = firstArgument(source.text, open);
            const key = resolveExpression(expression, source.text, options.prefKeys ?? {});
            const covered = key !== null && (
                localStorageKeyCoveredBy(key, options.coveredPrefixes)
                || localStorageKeyCoveredBy(key, options.ephemeralKeys)
            );
            findings.push({ path: source.path, expression, key, covered });
        }
    }
    return {
        findings,
        unresolved: findings.filter(f => f.key === null),
        uncovered: findings.filter(f => f.key !== null && !f.covered),
    };
};
