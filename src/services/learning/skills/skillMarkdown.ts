/** Reads and writes the text of a skill: a `name` and a `description` between `---` lines, then the procedure. */

/** A skill whose text could be read. `name` and `description` can be missing in a file from elsewhere. */
export interface ParsedSkillMarkdown {
    name?: string;
    description?: string;
    body: string;
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
/** Matches a `key:` on any line, because the first line may be a comment or empty. */
const KEY_LINE = /^[A-Za-z][\w-]*[ \t]*:/m;
/** The start of a YAML text over several lines: `>` or `|`, then an optional `+` or `-` and an optional indent. */
const BLOCK_SCALAR = /^([>|])(?:([+-])?([1-9])?|([1-9])([+-])?)?$/;
const BLOCK_OPENER_LINE = /^[A-Za-z][\w-]*:[ \t]*[>|](?:[+-][1-9]|[1-9][+-]|[+-]|[1-9])?[ \t]*$/;

/** A short fingerprint (FNV-1a). A writer passes back the version it read, so that it cannot overwrite a newer one. */
export const contentVersion = (content: string): string => {
    let hash = 2166136261;
    for (let i = 0; i < content.length; i += 1) {
        hash ^= content.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
};

/** A text box in the browser gives `\r\n`. One skill must not have both kinds of line ending. */
export const normalizeLineEndings = (text: string): string => text.replace(/\r\n?/g, '\n');

export const yamlString = (value: string): string => JSON.stringify(value);

/** A value on one line, without its quotes. */
export const decodeScalar = (value: string | undefined): string | undefined => {
    const text = value?.trim();
    if (!text) return undefined;
    if (text.startsWith('"')) {
        try {
            const parsed: unknown = JSON.parse(text);
            if (typeof parsed === 'string') return parsed;
        } catch { /* use the text as it is */ }
    }
    if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
    return text;
};

const indentOf = (line: string): number => line.match(/^[ \t]*/)?.[0].length ?? 0;

/** The indented lines below a key, without their indent and without empty lines at the end. */
const blockLines = (following: readonly string[], fixedIndent: number | null): string[] => {
    const lines: string[] = [];
    let indent = fixedIndent;
    for (const line of following) {
        if (line.trim() === '') {
            lines.push('');
            continue;
        }
        indent ??= indentOf(line);
        if (indentOf(line) < indent) break;
        lines.push(line.slice(indent));
    }
    while (lines[lines.length - 1] === '') lines.pop();
    return lines;
};

/** Joins lines with spaces. An empty line becomes a line break. */
const foldLines = (lines: readonly string[]): string => lines.reduce((text, line) => {
    if (line === '') return `${text}\n`;
    return text === '' || text.endsWith('\n') ? text + line : `${text} ${line}`;
}, '');

const readKey = (head: readonly string[], key: string): string | undefined => {
    const opener = new RegExp(`^${key}:`, 'i');
    const index = head.findIndex(line => opener.test(line));
    if (index < 0) return undefined;
    const value = head[index].slice(head[index].indexOf(':') + 1).trim();
    const block = BLOCK_SCALAR.exec(value);
    if (!block) return decodeScalar(value);
    const extraIndent = Number(block[3] ?? block[4] ?? 0);
    const lines = blockLines(head.slice(index + 1), extraIndent > 0 ? indentOf(head[index]) + extraIndent : null);
    if (lines.length === 0) return undefined;
    return block[1] === '|' ? lines.join('\n') : foldLines(lines);
};

/** When the closing `---` is missing, the head ends at the first line that is not a key or part of one. */
const splitUnclosed = (text: string): { head: string[]; body: string } => {
    const lines = text.split(/\r?\n/);
    let end = 1;
    let isInBlock = false;
    while (end < lines.length) {
        const line = lines[end];
        if (isInBlock) {
            if (line.trim() !== '' && !/^[ \t]/.test(line)) break;
        } else {
            if (!KEY_LINE.test(line)) break;
            isInBlock = BLOCK_OPENER_LINE.test(line);
        }
        end += 1;
    }
    return end === 1 ? { head: [], body: text } : { head: lines.slice(1, end), body: lines.slice(end).join('\n') };
};

const splitMarkdown = (text: string): { head: string[]; body: string } => {
    const match = FRONTMATTER.exec(text);
    // Without a key, the two `---` lines are just lines in the text.
    if (match && KEY_LINE.test(match[1])) return { head: match[1].split(/\r?\n/), body: match[2] };
    return /^---\r?\n/.test(text) ? splitUnclosed(text) : { head: [], body: text };
};

/** Reads any skill text, also a damaged one. A file without a head is all body. Null when there is nothing in it. */
export const parseSkillMarkdown = (content: string): ParsedSkillMarkdown | null => {
    const { head, body: rawBody } = splitMarkdown(content || '');
    const body = rawBody.trim();
    if (head.length === 0) return body ? { body } : null;
    const name = readKey(head, 'name');
    const description = readKey(head, 'description');
    return name || description || body ? { name, description, body } : null;
};

/** The text of a new skill. */
export const composeSkillMarkdown = (name: string, description: string, body: string): string => [
    '---',
    `name: ${yamlString(name.trim())}`,
    `description: ${yamlString(description.trim())}`,
    '---',
    '',
    body.trim(),
    '',
].join('\n');

/** Replaces the changed values in the head and keeps every other line, comments included. */
const updateHead = (head: string, values: ReadonlyMap<string, string>, changed: ReadonlySet<string>): string[] => {
    const lines: string[] = [];
    const seen = new Set<string>();
    let isDropping = false;
    for (const line of head.split(/\r?\n/)) {
        const key = line.match(/^(name|description):/i)?.[1].toLowerCase();
        if (key) {
            seen.add(key);
            isDropping = changed.has(key);
            const value = line.slice(line.indexOf(':') + 1).trim();
            const comment = value.match(/^("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|.*?)([ \t]+#.*)?$/)?.[2] ?? '';
            lines.push(isDropping ? `${key}: ${yamlString(values.get(key) ?? '')}${comment}` : line);
            continue;
        }
        const isCommentOrBlank = /^\s*(?:#|$)/.test(line);
        if (!isCommentOrBlank && !/^[ \t]/.test(line)) isDropping = false;
        if (!isDropping || isCommentOrBlank) lines.push(line);
    }
    const missing = [...values].filter(([key]) => !seen.has(key)).map(([key, value]) => `${key}: ${yamlString(value)}`);
    return [...lines, ...missing];
};

/** Changes an existing skill text. What the author wrote around the changed values stays. */
export const updateSkillMarkdown = (content: string, name: string, description: string, body: string): string => {
    const match = FRONTMATTER.exec(content);
    if (!match) return composeSkillMarkdown(name, description, body);
    const parsed = parseSkillMarkdown(content);
    const values = new Map([['name', name], ['description', description]]);
    const changed = new Set<string>();
    if (parsed?.name !== name) changed.add('name');
    if (parsed?.description !== description) changed.add('description');
    const isSameBody = parsed?.body === body;
    if (changed.size === 0 && isSameBody) return content;
    const newBody = isSameBody ? normalizeLineEndings(match[2]) : `\n${body}\n`;
    return `---\n${updateHead(match[1], values, changed).join('\n')}\n---\n${newBody}`;
};
