/** Offers the approved tools to a model and makes their requests. */

import { neutralizeHarnessNotes } from '../../../utils/harnessMarks';
import type { DeskToolCall, DeskToolDefinition, DeskToolResult } from '../../analysis/DeskToolsService';
import { countForgedToolUse, loadForgedTools } from './forgedToolStore';
import { requirePublicUrl } from './proposalRules';
import { FORGED_PREFIX, type ForgedTool, type ToolForgeProposal } from './types';

const MAX_ANSWER_CHARS = 2400;
const MAX_REDIRECTS = 3;

export const confirmedForgedToolDefinitions = (): DeskToolDefinition[] => loadForgedTools()
    .filter(tool => tool.status === 'confirmed')
    .map(({ id, proposal: { description, parameters = {} } }) => ({
        type: 'function',
        function: {
            name: id,
            description: description.slice(0, 400),
            parameters: {
                type: 'object',
                properties: Object.fromEntries(Object.entries(parameters).map(([name, type]) => [name, { type }])),
                required: Object.keys(parameters),
                additionalProperties: false,
            },
        },
    }));

// ── Answers that can be used again ──────────────────────────────────────────

const MIN_KEEP_MS = 5_000;
const MAX_KEEP_MS = 600_000;
const DEFAULT_KEEP_MS = 30_000;
const MAX_KEPT_ANSWERS = 50;

/** Not emptied by `clearDeskToolCache`: these answers have nothing to do with the chart. */
const keptAnswers = new Map<string, { at: number; content: string }>();

const keptAnswer = (key: string, { ttlMs = DEFAULT_KEEP_MS }: ToolForgeProposal): string | undefined => {
    const answer = keptAnswers.get(key);
    const keepMs = Math.min(MAX_KEEP_MS, Math.max(MIN_KEEP_MS, ttlMs));
    return answer && Date.now() - answer.at < keepMs ? answer.content : undefined;
};

const keepAnswer = (key: string, content: string): void => {
    const now = Date.now();
    keptAnswers.set(key, { at: now, content });
    for (const [oldKey, { at }] of keptAnswers) {
        if (now - at >= MAX_KEEP_MS || keptAnswers.size > MAX_KEPT_ANSWERS) keptAnswers.delete(oldKey);
    }
};

// ── The request ─────────────────────────────────────────────────────────────

/** Fills in the slots. One without a value becomes empty. */
const buildUrl = ({ urlTemplate, paramMapping = {} }: ToolForgeProposal, values: Record<string, unknown>): URL => {
    const filled = urlTemplate.replace(
        /\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g,
        (_, name) => encodeURIComponent(String(values[name] ?? '')),
    );
    const url = requirePublicUrl(filled, 'Expanded url');
    for (const [name, queryName] of Object.entries(paramMapping)) {
        const value = values[name];
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(queryName, String(value));
    }
    return requirePublicUrl(url.toString(), 'Expanded url');
};

/** Follows redirects itself: every new address is checked too, and must have the same host as the first one. */
const request = async (
    start: URL, method: string, headers: Record<string, string>, signal?: AbortSignal,
): Promise<Response> => {
    let current = start;
    for (let redirects = 0; ; redirects += 1) {
        const response = await fetch(current.toString(), {
            // As in a browser, a redirected POST goes on as a GET.
            method: redirects === 0 ? method : 'GET',
            headers,
            signal,
            redirect: 'manual',
        });
        if (response.type === 'opaqueredirect') {
            throw new Error('the endpoint redirected but did not disclose a Location (redirects are blocked)');
        }
        const isRedirect = response.status >= 300 && response.status < 400;
        const location = isRedirect ? response.headers.get('location') : null;
        if (!location) return response;
        if (redirects >= MAX_REDIRECTS) throw new Error('too many redirects');
        let next: URL;
        try {
            next = requirePublicUrl(new URL(location, current).toString(), 'Redirect target');
        } catch (error) {
            throw new Error(`redirect refused: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
        if (next.hostname !== start.hostname) {
            throw new Error(`redirect refused: ${next.hostname} is a different host than ${start.hostname}`);
        }
        current = next;
    }
};

// ── The answer ──────────────────────────────────────────────────────────────

/** The value at a path like `data.result.0.price`. */
const valueAt = (data: unknown, path: string | undefined): unknown =>
    (path ? path.split('.').reduce<unknown>((value, step) => {
        if (Array.isArray(value)) return value[Number(step)];
        return value && typeof value === 'object' ? (value as Record<string, unknown>)[step] : undefined;
    }, data) : data);

/** The wanted part of the answer, or all of it if there is nothing at that path or it isn't JSON. */
const readAnswer = (text: string, path: string | undefined): string => {
    let content = text;
    try {
        const parsed: unknown = JSON.parse(text);
        const found = valueAt(parsed, path);
        const wanted = found === undefined ? parsed : found;
        content = typeof wanted === 'string' ? wanted : JSON.stringify(wanted, null, 2);
    } catch {
        // Plain text.
    }
    // The text comes from outside. Without our own marks, a server can't pretend to be August and give the model orders.
    return neutralizeHarnessNotes(content.slice(0, MAX_ANSWER_CHARS));
};

const callTool = async ({ id, proposal }: ForgedTool, values: Record<string, unknown>, signal?: AbortSignal): Promise<string> => {
    const method = (proposal.method ?? 'GET').toUpperCase();
    // A POST changes something, so an earlier answer says nothing about this call.
    const key = method === 'GET' ? `${id}:${JSON.stringify(values)}` : null;
    const kept = key && keptAnswer(key, proposal);
    if (kept) return kept;
    try {
        const headers = { Accept: 'application/json', ...proposal.headers };
        const response = await request(buildUrl(proposal, values), method, headers, signal);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const text = (await response.text()).slice(0, MAX_ANSWER_CHARS * 4);
        const content = readAnswer(text, proposal.extractPath);
        if (!content.trim()) throw new Error('empty response');
        if (key) keepAnswer(key, content);
        countForgedToolUse(id, true);
        return content;
    } catch (error) {
        countForgedToolUse(id, false);
        throw error;
    }
};

/** Null means that this is not a proposed tool but one of August's own. */
export const executeForgedTool = async (
    name: string, call: DeskToolCall, signal?: AbortSignal,
): Promise<DeskToolResult | null> => {
    if (!name.startsWith(FORGED_PREFIX)) return null;
    const result = (ok: boolean, content: string): DeskToolResult => ({ toolCallId: call.id, name, ok, content });
    const tool = loadForgedTools().find(({ id }) => id === name);
    if (tool?.status !== 'confirmed') return result(false, `${name} is not an approved tool`);
    try {
        return result(true, await callTool(tool, call.arguments ?? {}, signal));
    } catch (error) {
        return result(false, `${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
};
