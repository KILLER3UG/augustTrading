/**
 * Tools a model proposes itself. Such a tool is only a description of a web request (address, method, headers, which
 * part of the answer to use), never code. The app makes the request and sets the limits, and the trader approves the
 * tool first.
 */

import type { DeskToolDefinition, DeskToolCall, DeskToolResult } from '../analysis/DeskToolsService';
import { neutralizeHarnessNotes } from '../../utils/harnessMarks';
import { hostAddresses, isSafeProviderTargetUrl, isPrivateOrReservedIp } from '../../../shared/providerRequestPolicy.cjs';

/** What a model sends to propose a tool. */
export interface ToolForgeProposal {
    name: string;
    description: string;
    /** JSON-schema properties the model may pass (string/number/boolean). */
    parameters: Record<string, 'string' | 'number' | 'boolean'>;
    /** URL template with {param} slots, e.g. https://api.x.com/v1/{symbol}/depth */
    urlTemplate: string;
    method?: 'GET' | 'POST';
    /** Fixed headers. No {param} is allowed in them, and no secrets belong there. */
    headers?: Record<string, string>;
    /** How proposal parameters map onto URL template slots / query string. */
    paramMapping?: Record<string, string>;
    /** JSONPath-ish dot path to extract before returning (e.g. 'data.result'). */
    extractPath?: string;
    /** Cache TTL override (ms). Clamped to [5s, 10min]. */
    ttlMs?: number;
}

/** A forged tool as stored (keyed `custom_<slug>`). */
export interface ForgedTool {
    id: string;
    proposal: ToolForgeProposal;
    /** candidate → confirmed → retired. Only CONFIRMED tools are offered. */
    status: 'candidate' | 'confirmed' | 'retired';
    uses: number;
    /** Calls that returned usable content (ok + non-empty). */
    successes: number;
    createdAt: string;
    updatedAt: string;
    /** Provenance: which provider/model proposed it. */
    proposedBy?: string;
}

const KEY = 'desk_tools_forged_v1';
/**
 * At most this many. Approved tools stay longest, then proposals, then retired ones; within a group the newest stay.
 * The log names every tool that is dropped.
 */
export const MAX_FORGED_TOOLS = 50;
const FORGE_ALLOWED_METHODS = ['GET', 'POST'] as const;
/** URL length + response budget guards. */
const MAX_URL_LENGTH = 600;
const MAX_RESPONSE_CHARS = 2400;
const MIN_TTL_MS = 5_000;
const MAX_TTL_MS = 600_000;
const DEFAULT_TTL_MS = 30_000;

const slugify = (s: string): string =>
    s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);

const nowIso = (): string => new Date().toISOString();

// ── Validation / hardening (deterministic, no model output trusted) ──

export interface ForgeValidation { ok: boolean; errors: string[] }

// The address is checked when a tool is saved and again before every call, because a {param} can also be the host. Only
// https, and never a private or local address. The rules are the same as for providers; a second list would drift
// apart.

/** The host without brackets and dots at the end: "localhost." is the same as "localhost". */
const bareHost = (hostname: string): string =>
    hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.+$/, '');

const isBlockedHost = (hostname: string): boolean => {
    const h = bareHost(hostname);
    if (!h) return true;
    if (h === 'localhost' || h.endsWith('.localhost')) return true;
    const { ipv4, ipv6 } = hostAddresses(h);
    // Names are not resolved here (the renderer has no DNS); a literal address
    // is classified by the one shared table.
    return Boolean(ipv4 || ipv6) && isPrivateOrReservedIp(h);
};

/** Throws when a URL (template or EXPANDED) is not safe to fetch. */
const assertSafeForgedUrl = (raw: string, context: string): URL => {
    let u: URL;
    try {
        u = new URL(raw);
    } catch {
        throw new Error(`${context} is not a valid absolute URL`);
    }
    if (u.protocol !== 'https:') throw new Error(`${context} must use https://`);
    if (u.username || u.password) throw new Error(`${context} must not embed credentials`);
    if (u.port === '22') throw new Error(`${context} must not use port 22`);
    // The shared URL policy first (credentials, link-local, scheme rules), then
    // the forged-tool rule: no private/loopback target at all.
    if (!isSafeProviderTargetUrl(u.toString())) throw new Error(`${context} points at a private/loopback host`);
    if (isBlockedHost(u.hostname)) throw new Error(`${context} points at a private/loopback host`);
    return u;
};

/** Host-position `{param}` slots are rejected at save time: they turn model
 *  arguments into the request destination (SSRF by construction). */
const hasHostSlot = (urlTemplate: string): boolean => {
    try {
        const u = new URL(urlTemplate);
        return /\{[a-zA-Z_][a-zA-Z0-9_]*\}/.test(u.host);
    } catch {
        return false;
    }
};

/** Validate a proposal against the forge's hard rules. */
export const validateProposal = (p: ToolForgeProposal): ForgeValidation => {
    const errors: string[] = [];
    const nameOk = slugify(p.name || '');
    if (!nameOk) errors.push('name is required');
    if (!(p.description ?? '').trim()) errors.push('description is required');
    if (!p.urlTemplate || !/^https:\/\//i.test(p.urlTemplate.trim())) {
        errors.push('urlTemplate must be an https:// URL template');
    }
    if ((p.urlTemplate ?? '').length > MAX_URL_LENGTH) errors.push(`urlTemplate exceeds ${MAX_URL_LENGTH} chars`);
    try {
        assertSafeForgedUrl(p.urlTemplate, 'urlTemplate');
        if (hasHostSlot(p.urlTemplate)) errors.push('urlTemplate must not place {param} slots in the host');
    } catch (e) {
        // Keep the legacy message shape for non-parseable templates.
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes('not a valid absolute URL')) errors.push('urlTemplate is not a valid URL');
        else errors.push(msg.replace(/^urlTemplate/, 'urlTemplate'));
    }
    const method = (p.method ?? 'GET').toUpperCase();
    if (!FORGE_ALLOWED_METHODS.includes(method as 'GET' | 'POST')) errors.push('method must be GET or POST');
    for (const [k, v] of Object.entries(p.headers ?? {})) {
        if (/\{[a-zA-Z]+\}/.test(v)) errors.push(`header "${k}" must not embed {param} slots`);
        if (/cookie|authorization/i.test(k) === false && /bearer|secret|token/i.test(v)) {
            // Non-auth headers carrying token-looking values are a leak vector.
            errors.push(`header "${k}" looks like it carries a secret`);
        }
    }
    for (const v of Object.values(p.parameters ?? {})) {
        if (!['string', 'number', 'boolean'].includes(v)) errors.push('parameters must be string/number/boolean types');
    }
    return { ok: errors.length === 0, errors };
};

/** Expand `{param}` slots in a template; unknown slots resolve to ''. */
const expandTemplate = (template: string, args: Record<string, unknown>): string =>
    template.replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (_, key) => {
        const v = args[key];
        return v === undefined || v === null ? '' : encodeURIComponent(String(v));
    });

/** Extract a dot path from parsed JSON ('data.result.0.price'). */
const extractDotPath = (data: unknown, path?: string): unknown => {
    if (!path) return data;
    return path.split('.').reduce<unknown>((acc, seg) => {
        if (acc === null || acc === undefined) return undefined;
        if (Array.isArray(acc)) return acc[Number(seg)];
        if (typeof acc === 'object') return (acc as Record<string, unknown>)[seg];
        return undefined;
    }, data);
};

/** Build the DeskToolDefinition a provider sees (OpenAI function shape). */
export const forgedToolDefinition = (t: ForgedTool): DeskToolDefinition => ({
    type: 'function',
    function: {
        name: t.id,
        description: t.proposal.description.slice(0, 400),
        parameters: {
            type: 'object',
            properties: Object.fromEntries(
                Object.entries(t.proposal.parameters ?? {}).map(([k, typ]) => [k, { type: typ }]),
            ),
            required: Object.keys(t.proposal.parameters ?? {}),
            additionalProperties: false,
        },
    },
});

/** All confirmed forged tools as definitions (merged into the desk set). */
export const confirmedForgedToolDefinitions = (tools?: ForgedTool[]): DeskToolDefinition[] =>
    (tools ?? loadForgedTools()).filter(t => t.status === 'confirmed').map(forgedToolDefinition);

// ── Execution (the harness runs the recipe; never the model) ──

/**
 * Follows redirects itself. Each new address is checked again and must have the same host as the first one, otherwise
 * the call fails.
 */
const MAX_FORGED_REDIRECTS = 3;

const fetchForgedRecipe = async (
    startUrl: string,
    init: { method: string; headers: Record<string, string> },
    signal?: AbortSignal,
): Promise<Response> => {
    const origin = assertSafeForgedUrl(startUrl, 'Expanded url');
    let current = origin;
    for (let hop = 0; ; hop += 1) {
        const res = await fetch(current.toString(), {
            method: hop === 0 ? init.method : 'GET', // browsers downgrade 301/302 POST→GET; mirror that
            headers: init.headers,
            signal,
            redirect: 'manual',
        });
        if (res.type === 'opaqueredirect') {
            throw new Error('the endpoint redirected but did not disclose a Location (redirects are blocked)');
        }
        const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
        if (!location) return res;
        if (hop >= MAX_FORGED_REDIRECTS) throw new Error('too many redirects');
        let next: URL;
        try {
            next = assertSafeForgedUrl(new URL(location, current).toString(), 'Redirect target');
        } catch (e) {
            throw new Error(`redirect refused: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
        }
        if (next.hostname.toLowerCase() !== origin.hostname.toLowerCase()) {
            throw new Error(`redirect refused: ${next.hostname} is a different host than ${origin.hostname}`);
        }
        current = next;
    }
};

/**
 * Execute a forged-tool call. Returns null when `name` is not a forged
 * tool (the desk executor falls through to the built-ins).
 */
export const executeForgedTool = async (
    name: string,
    call: DeskToolCall,
    signal?: AbortSignal,
    tools?: ForgedTool[],
): Promise<DeskToolResult | null> => {
    if (!name.startsWith('custom_')) return null;
    const tool = (tools ?? loadForgedTools()).find(t => t.id === name);
    if (!tool || tool.status !== 'confirmed') {
        return { toolCallId: call.id, name, ok: false, content: `${name} is not an approved tool` };
    }
    const method = (tool.proposal.method ?? 'GET').toUpperCase();
    // Only reads are cached. A POST changes something, so a stored "success" would be a lie.
    const cacheable = method === 'GET';
    // One entry per tool and arguments, for as long as the tool says.
    const cacheKey = `forged:${name}:${JSON.stringify(call.arguments ?? {})}`;
    const cached = cacheable ? forgedCache.get(cacheKey) : undefined;
    const ttl = Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, tool.proposal.ttlMs ?? DEFAULT_TTL_MS));
    if (cached && Date.now() - cached.at < ttl) {
        return { toolCallId: call.id, name, ok: true, content: cached.content };
    }
    try {
        const url = expandTemplate(tool.proposal.urlTemplate, call.arguments ?? {});
        // The address with its values filled in. When it was saved, only the template could be checked.
        const safeUrl = assertSafeForgedUrl(url, 'Expanded url');
        const queryEntries = Object.entries(tool.proposal.paramMapping ?? {})
            .map(([param, slot]) => [slot, (call.arguments ?? {})[param]] as const)
            .filter(([, v]) => v !== undefined && v !== null && v !== '');
        for (const [slot, v] of queryEntries) safeUrl.searchParams.set(slot, String(v));
        const finalUrl = safeUrl.toString();
        assertSafeForgedUrl(finalUrl, 'Expanded url');
        const res = await fetchForgedRecipe(
            finalUrl,
            { method, headers: { Accept: 'application/json', ...(tool.proposal.headers ?? {}) } },
            signal,
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = (await res.text()).slice(0, MAX_RESPONSE_CHARS * 4);
        let content: string;
        try {
            const parsed: unknown = JSON.parse(text);
            const extracted = extractDotPath(parsed, tool.proposal.extractPath);
            // Nothing at `extractPath`: use the whole answer.
            if (extracted === undefined) {
                content = typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2);
            } else {
                content = typeof extracted === 'string' ? extracted : JSON.stringify(extracted, null, 2);
            }
        } catch {
            content = text;
        }
        content = content.slice(0, MAX_RESPONSE_CHARS);
        // The text comes from outside. Our own note marks are removed, so that a server can't pretend to be the app and
        // give the model orders.
        content = neutralizeHarnessNotes(content);
        if (!content.trim()) throw new Error('empty response');
        if (cacheable) {
            forgedCache.set(cacheKey, { at: Date.now(), content });
            trimForgedCache();
        }
        recordForgedUse(name, true);
        return { toolCallId: call.id, name, ok: true, content };
    } catch (err) {
        recordForgedUse(name, false);
        return {
            toolCallId: call.id,
            name,
            ok: false,
            content: `${name} failed: ${err instanceof Error ? err.message : String(err)}`,
        };
    }
};

const forgedCache = new Map<string, { at: number; content: string }>();
const FORGED_CACHE_MAX = 50;

/** Removes old entries when a new one is written. `clearDeskToolCache` leaves these alone on purpose. */
const trimForgedCache = (): void => {
    const now = Date.now();
    for (const [key, entry] of forgedCache) {
        if (now - entry.at >= MAX_TTL_MS) forgedCache.delete(key);
    }
    while (forgedCache.size > FORGED_CACHE_MAX) {
        const oldest = forgedCache.keys().next().value;
        if (oldest === undefined) break;
        forgedCache.delete(oldest);
    }
};

// ── Persistence + lifecycle (same store pattern as the roster) ──

/** Stored rows can be damaged. A bad one is dropped and counted, so that it doesn't break the list of tools. */
const isForgedToolRow = (row: unknown): row is ForgedTool => {
    if (!row || typeof row !== 'object') return false;
    const t = row as Partial<ForgedTool>;
    if (typeof t.id !== 'string' || !t.id.startsWith('custom_')) return false;
    if (t.status !== 'candidate' && t.status !== 'confirmed' && t.status !== 'retired') return false;
    const p = t.proposal as Partial<ToolForgeProposal> | undefined;
    if (!p || typeof p !== 'object') return false;
    if (typeof p.urlTemplate !== 'string' || !p.urlTemplate) return false;
    if (typeof p.description !== 'string') return false;
    if (p.parameters !== undefined && (!p.parameters || typeof p.parameters !== 'object' || Array.isArray(p.parameters))) return false;
    if (p.method !== undefined && p.method !== 'GET' && p.method !== 'POST') return false;
    return true;
};

const load = (): ForgedTool[] => {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    try {
        const raw = window.localStorage.getItem(KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        const rows = parsed.filter(isForgedToolRow);
        if (rows.length !== parsed.length) {
            console.warn(`[toolForge] dropped ${parsed.length - rows.length} unreadable forged-tool row(s)`);
        }
        return rows;
    } catch { return []; }
};

/** Who goes first when there are too many: retired tools, then proposals, approved ones last. */
const FORGED_EVICTION_RANK: Record<ForgedTool['status'], number> = {
    confirmed: 0,
    candidate: 1,
    retired: 2,
};

/**
 * Keeps the most important rows and returns the ids of the rest. By status, then by age; with the same time, the later
 * row stays.
 */
const fitForgedTools = (items: ForgedTool[]): ForgedTool[] => {
    if (items.length <= MAX_FORGED_TOOLS) return items;
    const stampOf = (t: ForgedTool): string =>
        typeof t.updatedAt === 'string' && t.updatedAt
            ? t.updatedAt
            : typeof t.createdAt === 'string' ? t.createdAt : '';
    const keep = new Set(items
        .map((t, i) => ({ t, i }))
        .sort((a, b) => {
            const ra = FORGED_EVICTION_RANK[a.t.status] ?? FORGED_EVICTION_RANK.candidate;
            const rb = FORGED_EVICTION_RANK[b.t.status] ?? FORGED_EVICTION_RANK.candidate;
            if (ra !== rb) return ra - rb;
            const ka = stampOf(a.t);
            const kb = stampOf(b.t);
            return ka === kb ? b.i - a.i : kb.localeCompare(ka);
        })
        .slice(0, MAX_FORGED_TOOLS)
        .map(x => x.t.id));
    const dropped = items.filter(t => !keep.has(t.id)).map(t => t.id);
    console.warn(`[toolForge] dropped ${dropped.length} lowest-priority forged tool(s) over the ${MAX_FORGED_TOOLS}-tool cap: ${dropped.join(', ')}`);
    return items.filter(t => keep.has(t.id));
};

/**
 * Saves the list and says whether it worked. The caller must check, or it would tell the trader that something was
 * saved when it wasn't.
 */
const save = (items: ForgedTool[]): boolean => {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    try {
        window.localStorage.setItem(KEY, JSON.stringify(fitForgedTools(items)));
        return true;
    } catch { return false; }
};

export const loadForgedTools = (): ForgedTool[] => load();

/** The app listens and shows a message. */
export const FORGED_PROPOSAL_EVENT = 'august:forged-proposal';

/**
 * Checks a proposal and stores it. A bad one throws. A tool with the same name that is already approved stays as it is,
 * and the proposal is dropped, so the approval isn't lost.
 */
export const proposeForgedTool = (proposal: ToolForgeProposal, proposedBy?: string): ForgedTool => {
    const v = validateProposal(proposal);
    if (!v.ok) throw new Error(`Invalid tool proposal: ${v.errors.join('; ')}`);
    const id = `custom_${slugify(proposal.name)}`;
    const existing = load().find(t => t.id === id);
    if (existing?.status === 'confirmed') {
        console.warn(`[toolForge] Re-proposal "${proposal.name}" ignored — a confirmed tool already owns the id "${id}". Retire it first to replace it.`);
        return existing;
    }
    const items = load().filter(t => t.id !== id);
    const tool: ForgedTool = {
        id,
        proposal,
        status: 'candidate',
        uses: 0,
        successes: 0,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        proposedBy,
    };
    if (!save([...items, tool])) {
        // Nothing was stored, so nothing may be reported as stored. The caller's
        // catch turns this into a real failure the model can act on, instead of a
        // receipt for a tool that does not exist.
        throw new Error('the proposal could not be stored (storage is full or unavailable), so nothing was saved');
    }
    try {
        window.dispatchEvent(new CustomEvent(FORGED_PROPOSAL_EVENT, { detail: { id: tool.id, name: proposal.name } }));
    } catch { /* non-DOM envs — ignore */ }
    return tool;
};

/** The human gate: only a user action moves candidate → confirmed. */
export const approveForgedTool = (id: string): ForgedTool | undefined => {
    const items = load();
    const t = items.find(x => x.id === id);
    if (!t) return undefined;
    t.status = 'confirmed';
    t.updatedAt = nowIso();
    // Undefined means the write did not land, so the caller must not report a
    // state change it cannot see after a reload.
    return save(items) ? t : undefined;
};

export const retireForgedTool = (id: string): ForgedTool | undefined => {
    const items = load();
    const t = items.find(x => x.id === id);
    if (!t) return undefined;
    t.status = 'retired';
    t.updatedAt = nowIso();
    return save(items) ? t : undefined;
};

/** True when the deletion reached storage. A caller that ignores this reports a
 *  removal that a reload will undo. */
export const deleteForgedTool = (id: string): boolean => save(load().filter(t => t.id !== id));

export const recordForgedUse = (id: string, ok: boolean): void => {
    const items = load();
    const t = items.find(x => x.id === id);
    if (!t) return;
    t.uses += 1;
    if (ok) t.successes += 1;
    t.updatedAt = nowIso();
    // Deliberately ignored: this runs AFTER the tool's real network call, and
    // turning a telemetry write into a thrown error would report a successful
    // request as a failed one. The count is best-effort; the action is not.
    save(items);
};

/** How often it was used and how often that worked. */
export const forgedToolStats = (id: string): { uses: number; successRate: number } => {
    const t = load().find(x => x.id === id);
    return { uses: t?.uses ?? 0, successRate: t && t.uses > 0 ? t.successes / t.uses : 0 };
};
