import { CHART_ACTION_TOOL_DEFS } from './toolSchemas/chartToolSchemas';
import { DESK_TOOL_DEFINITIONS } from './definitions';
import type { DeskToolCall, DeskToolDefinition } from './types';

/** Reads the tool calls out of a model's answer, both the normal kind and calls that a model writes as text. */

/** The most calls that are read from one text. */
const MAX_TEXT_CALLS = 4;

const definitionOf = (toolName: string): DeskToolDefinition | undefined =>
    [...DESK_TOOL_DEFINITIONS, ...CHART_ACTION_TOOL_DEFS].find(d => d.function.name === toolName);

const isObject = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);

export function parseOpenAIToolCalls(message: unknown): DeskToolCall[] {
    const msg = message as { tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } | null;
    if (!msg?.tool_calls?.length) return [];
    return msg.tool_calls.map((tc, i) => {
        let args: Record<string, unknown>;
        try {
            args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
            // `stepRecoveryCore` shows this text to the model, so it can correct it.
            args = { raw: tc.function?.arguments || '', _invalidJsonRaw: tc.function?.arguments || '' };
        }
        return {
            id: tc.id || `call_${i}`,
            name: tc.function?.name || '',
            arguments: args && typeof args === 'object' ? args : {},
        };
    }).filter(c => c.name);
}

/**
 * The argument that plain text stands for, or null when that isn't clear. It is only clear for a tool that requires
 * exactly one argument, and that is a text.
 */
const bareTextArgumentFor = (toolName: string): string | null => {
    if (toolName === 'web_search') return 'query';
    const parameters = definitionOf(toolName)?.function.parameters;
    const required = parameters?.required ?? [];
    if (required.length !== 1) return null;
    const property = parameters?.properties[required[0]] as { type?: unknown } | undefined;
    return property?.type === 'string' ? required[0] : null;
};

const isJsonObjectText = (raw: string): boolean => {
    try {
        return isObject(JSON.parse(raw));
    } catch {
        return false;
    }
};

/** The arguments inside a `<tool_call name="…">` block, or null when they can't be read. */
const parseTextToolArguments = (toolName: string, raw: string): Record<string, unknown> | null => {
    if (!raw) return {};
    let value: unknown = raw;
    try {
        value = JSON.parse(raw);
    } catch {
        // Plain text without quotes.
    }
    if (isObject(value)) return value;
    if (typeof value !== 'string') return null;
    const only = bareTextArgumentFor(toolName);
    return only ? { [only]: value } : null;
};

/** The value of `<parameter=key>value</parameter>`. It stays text when the tool wants text, so that an id of digits
 *  doesn't become a number. Else it is read as JSON when possible. */
const coerceXmlParameter = (toolName: string, key: string, raw: string): unknown => {
    const value = raw.replace(/^\n+|\n+$/g, '').trim();
    const type = (definitionOf(toolName)?.function.parameters.properties[key] as { type?: unknown } | undefined)?.type;
    if (type === 'string') return value;
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
};

/**
 * Reads the two forms that local models write when their server doesn't turn them into real calls:
 *  - Qwen3-Coder and LFM: `<tool_call><function=NAME><parameter=key>value</parameter></function></tool_call>`
 *  - Hermes and Qwen2.5: `<tool_call>{"name":"NAME","arguments":{…}}</tool_call>`
 */
const parseLocalModelToolCalls = (text: string): DeskToolCall[] => {
    const calls: DeskToolCall[] = [];
    const xmlCall = /<tool_call\s*>\s*<function\s*=\s*([A-Za-z0-9_.-]+)\s*>([\s\S]*?)<\/function\s*>\s*<\/tool_call\s*>/gi;
    const xmlParameter = /<parameter\s*=\s*([A-Za-z0-9_.-]+)\s*>([\s\S]*?)<\/parameter\s*>/gi;
    for (const [, name, body] of text.matchAll(xmlCall)) {
        const args: Record<string, unknown> = {};
        for (const [, key, value] of body.matchAll(xmlParameter)) args[key] = coerceXmlParameter(name, key, value);
        calls.push({ id: `text_${calls.length}`, name, arguments: args });
        if (calls.length >= MAX_TEXT_CALLS) break;
    }
    if (calls.length > 0) return calls;

    for (const [, body] of text.matchAll(/<tool_call\s*>\s*(\{[\s\S]*?\})\s*<\/tool_call\s*>/gi)) {
        try {
            const parsed = JSON.parse(body) as { name?: unknown; arguments?: unknown };
            const args: unknown = typeof parsed.arguments === 'string' ? JSON.parse(parsed.arguments) : parsed.arguments ?? {};
            if (typeof parsed.name !== 'string' || !parsed.name || !isObject(args)) return [];
            calls.push({ id: `text_${calls.length}`, name: parsed.name, arguments: args });
        } catch {
            return [];
        }
        if (calls.length >= MAX_TEXT_CALLS) break;
    }
    return calls;
};

/**
 * Reads calls that were written as text. August teaches models without tool support this form:
 * `<tool_call name="web_search">{"query":"..."}</tool_call>`.
 */
export function parseTextToolCalls(text: string): DeskToolCall[] {
    if (!text) return [];
    if (!/<tool_call\s+name=/i.test(text)) return parseLocalModelToolCalls(text);
    const calls: DeskToolCall[] = [];
    for (const [, name, body] of text.matchAll(/<tool_call\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/tool_call>/gi)) {
        const args = parseTextToolArguments(name, body.trim());
        // Run none of them when one can't be read. The tool loop then shows the model its mistake.
        if (!args) return [];
        calls.push({ id: `text_${calls.length}`, name, arguments: args });
        if (calls.length >= MAX_TEXT_CALLS) break;
    }
    return calls;
}

export function stripTextToolCalls(text: string): string {
    return text
        .replace(/<tool_call\s+name=["'][^"']+["']\s*>[\s\S]*?<\/tool_call\s*>/gi, '')
        // Broken calls and leftover tags must not show in the answer either.
        .replace(/<tool_call\s*>[\s\S]*?<\/tool_call\s*>/gi, '')
        .replace(/<function\s*=[^>]*>[\s\S]*?<\/function\s*>/gi, '')
        .replace(/<parameter\s*=[^>]*>[\s\S]*?<\/parameter\s*>/gi, '')
        .replace(/<\/?(?:tool_call|function|parameter)\b[^>]*>/gi, '')
        .trim();
}

/** What is wrong with a tool call that was written as text, in words for the model, or null when nothing is. */
export const malformedToolCallReason = (text: string): string | null => {
    if (!text) return null;
    if (/<function\s*=/i.test(text)) return 'a `<function=…>` block — the protocol is <tool_call name="TOOL_NAME">{"arg":"value"}</tool_call>';
    if (/<parameter(\s|=|\/)/i.test(text)) return 'a `<parameter=…>` block — parameters live INSIDE the JSON object: <tool_call name="TOOL_NAME">{"param":"value"}</tool_call>';
    if (/<tool_call\s*>/i.test(text)) return 'a `<tool_call>` block without a name attribute — emit <tool_call name="TOOL_NAME">{"arg":"value"}</tool_call>';
    if (/<tool_call\s/i.test(text) && !/<\/tool_call\s*>/i.test(text)) return 'an unclosed `<tool_call>` block — close it with </tool_call>';
    const named = /<tool_call\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/tool_call\s*>/i.exec(text);
    if (named && named[2].trim() && !isJsonObjectText(named[2].trim())) {
        return `a <tool_call> for \`${named[1]}\` whose body is not a JSON object — arguments belong INSIDE the block, e.g. <tool_call name="${named[1]}">{"arg":"value"}</tool_call>`;
    }
    return null;
};

/**
 * Whether a call without its closing tag was cut off. If so, writing the same again would be cut off again. When the
 * arguments are complete, the model only forgot the tag.
 */
export const looksTruncatedToolCall = (text: string): boolean => {
    if (!/<tool_call\s/i.test(text) || /<\/tool_call\s*>/i.test(text)) return false;
    const tail = text.slice(text.lastIndexOf('>') + 1).trim();
    if (!tail.startsWith('{') && !tail.startsWith('[')) return true;
    return !/[}\]]$/.test(tail);
};
