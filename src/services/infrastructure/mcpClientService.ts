/**
 * mcpClientService — the renderer's outbound-MCP half.
 *
 * The sockets and processes live in `crates/august-runtime/src/mcp.rs` (main). This module
 * persists the trader's server list, encrypts secret headers/env at rest on
 * desktop, caches discovered tool schemas, and executes `mcp__*` calls through
 * the host. On a plain web build there is no bridge: every read is empty and
 * every write answers "desktop only" — never a throw.
 */

import { getActiveUsername } from '../../utils/activeUser';
import {
    makeMcpToolName,
    mcpToolAllowedInContext,
    validateMcpServerConfig,
    type McpDiscoveredTool,
    type McpServerConfig,
    type McpServerStatus,
} from '../../utils/mcpClientCore';

export interface McpToolDefinition {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: {
            type: 'object';
            properties: Record<string, unknown>;
            required?: string[];
            additionalProperties?: boolean;
        };
    };
}

export interface McpToolCatalogEntry {
    name: string;
    description: string;
}

export interface McpExecutionResult {
    ok: boolean;
    content?: string;
    error?: string;
}

interface McpBridge {
    connect: (config: McpServerConfig) => Promise<{ ok: boolean; status?: McpServerStatus; error?: string }>;
    disconnect: (id: string) => Promise<{ ok: boolean }>;
    listTools: (id: string) => Promise<{ ok: boolean; tools?: McpDiscoveredTool[]; error?: string }>;
    callTool: (
        serverId: string,
        toolName: string,
        args: Record<string, unknown>,
        timeoutMs?: number,
    ) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
    status: () => Promise<McpServerStatus[]>;
}

const STORAGE_PREFIX = 'mcp_servers_v1_';
const SECRET_PREFIX = 'enc:v1:';
const DEFAULT_CALL_TIMEOUT_MS = 20_000;

const bridge = (): McpBridge | undefined => {
    try {
        return (window as unknown as { electronAPI?: { mcp?: McpBridge } }).electronAPI?.mcp;
    } catch {
        return undefined;
    }
};

export const isMcpAvailable = (): boolean => !!bridge();

const storageKey = (username = getActiveUsername() || 'default'): string => `${STORAGE_PREFIX}${username}`;

const seal = async (value: string): Promise<string> => {
    const api = bridge();
    if (!api || !value) return value;
    try {
        const sealed = await (window as unknown as { electronAPI?: { encryptSecret?: (s: string) => Promise<string | null> } })
            .electronAPI?.encryptSecret?.(value);
        return sealed || value;
    } catch {
        return value;
    }
};

const open = async (value: string): Promise<string> => {
    if (!value.startsWith(SECRET_PREFIX)) return value;
    const api = (window as unknown as { electronAPI?: { decryptSecret?: (s: string) => Promise<string | null> } }).electronAPI;
    try {
        return (await api?.decryptSecret?.(value)) ?? '';
    } catch {
        return '';
    }
};

const sealRecord = async (record: Record<string, string> | undefined): Promise<Record<string, string> | undefined> => {
    if (!record) return undefined;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(record)) out[key] = await seal(value);
    return out;
};

const openRecord = async (record: Record<string, string> | undefined): Promise<Record<string, string> | undefined> => {
    if (!record) return undefined;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(record)) out[key] = await open(value);
    return out;
};

export const loadMcpServers = async (username = getActiveUsername() || 'default'): Promise<McpServerConfig[]> => {
    try {
        const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(storageKey(username));
        if (!raw) return [];
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const out: McpServerConfig[] = [];
        for (const row of parsed) {
            const validated = validateMcpServerConfig(row);
            if (!validated.ok) continue;
            const cfg = validated.config;
            out.push({
                ...cfg,
                ...(cfg.env ? { env: await openRecord(cfg.env) } : {}),
                ...(cfg.headers ? { headers: await openRecord(cfg.headers) } : {}),
            });
        }
        return out;
    } catch {
        return [];
    }
};

export const saveMcpServers = async (
    servers: readonly McpServerConfig[],
    username = getActiveUsername() || 'default',
): Promise<{ ok: boolean; error?: string }> => {
    if (!isMcpAvailable()) return { ok: false, error: 'External MCP servers require the August Desktop app.' };
    const previous = await loadMcpServers(username);
    const clean: McpServerConfig[] = [];
    for (const row of servers) {
        const validated = validateMcpServerConfig(row);
        if (!validated.ok) return { ok: false, error: validated.error };
        clean.push({
            ...validated.config,
            ...(validated.config.env ? { env: await sealRecord(validated.config.env) } : {}),
            ...(validated.config.headers ? { headers: await sealRecord(validated.config.headers) } : {}),
        });
    }
    try {
        localStorage.setItem(storageKey(username), JSON.stringify(clean));
        // A disabled or deleted stdio server must not keep its child alive —
        // only touch live host connections when saving the active UI profile's list.
        const activeUser = getActiveUsername() || 'default';
        const api = bridge();
        if (api && username.toLowerCase() === activeUser.toLowerCase()) {
            const enabled = new Set(clean.filter(s => s.enabled).map(s => s.id));
            const live = await api.status().catch(() => [] as McpServerStatus[]);
            const ids = new Set([...previous.map(s => s.id), ...live.map(s => s.id)]);
            for (const id of ids) {
                if (!enabled.has(id)) {
                    await api.disconnect(id).catch(() => ({ ok: false }));
                }
            }
            cache = null;
        }
        return { ok: true };
    } catch {
        return { ok: false, error: 'The MCP server list could not be saved.' };
    }
};

interface McpCache {
    servers: McpServerConfig[];
    definitions: McpToolDefinition[];
    catalog: McpToolCatalogEntry[];
    byName: Map<string, { server: McpServerConfig; tool: McpDiscoveredTool }>;
    statuses: McpServerStatus[];
}

let cache: McpCache | null = null;
let priming: Promise<McpCache> | null = null;

const definitionFor = (fullName: string, server: McpServerConfig, tool: McpDiscoveredTool): McpToolDefinition => ({
    type: 'function',
    function: {
        name: fullName,
        description: `[MCP · ${server.name}] ${(tool.description || tool.name).slice(0, 900)}`,
        parameters: (() => {
            const schema = (tool.inputSchema && typeof tool.inputSchema === 'object')
                ? tool.inputSchema as Record<string, unknown>
                : null;
            const properties = schema && typeof schema.properties === 'object' && schema.properties
                ? schema.properties as Record<string, unknown>
                : {};
            return {
                type: 'object' as const,
                properties,
                ...(Array.isArray(schema?.required) ? { required: schema!.required.map(String) } : {}),
                ...(typeof schema?.additionalProperties === 'boolean' ? { additionalProperties: schema.additionalProperties } : {}),
            };
        })(),
    },
});

const build = async (): Promise<McpCache> => {
    const api = bridge();
    if (!api) return { servers: [], definitions: [], catalog: [], byName: new Map(), statuses: [] };
    const servers = await loadMcpServers();
    // Drop hosts for anything no longer enabled/present. The host is the only
    // place with a live child process, so it must hear the removal.
    const desired = new Set(servers.filter(s => s.enabled).map(s => s.id));
    const live = await api.status().catch(() => [] as McpServerStatus[]);
    for (const row of live) {
        if (!desired.has(row.id)) {
            await api.disconnect(row.id).catch(() => ({ ok: false }));
        }
    }
    const definitions: McpToolDefinition[] = [];
    const catalog: McpToolCatalogEntry[] = [];
    const byName = new Map<string, { server: McpServerConfig; tool: McpDiscoveredTool }>();
    const statuses: McpServerStatus[] = [];
    for (const server of servers) {
        if (!server.enabled) continue;
        const connected = await api.connect(server);
        if (!connected.ok) {
            statuses.push({
                id: server.id, name: server.name, transport: server.transport,
                status: 'error', toolCount: 0, error: connected.error,
            });
            continue;
        }
        const listed = await api.listTools(server.id);
        if (!listed.ok || !listed.tools) {
            statuses.push({
                id: server.id, name: server.name, transport: server.transport,
                status: 'error', toolCount: 0, error: listed.error,
            });
            continue;
        }
        for (const tool of listed.tools) {
            if (!tool || typeof tool.name !== 'string') continue;
            let fullName = makeMcpToolName(server.id, tool.name);
            if (byName.has(fullName)) {
                const suffix = `_${byName.size + 1}`;
                fullName = `${fullName.slice(0, 63 - suffix.length)}${suffix}`;
            }
            const definition = definitionFor(fullName, server, tool);
            definitions.push(definition);
            catalog.push({ name: fullName, description: definition.function.description });
            byName.set(fullName, { server, tool });
        }
        statuses.push({
            id: server.id, name: server.name, transport: server.transport,
            status: 'connected', toolCount: listed.tools.length,
            ...(connected.status?.protocolVersion ? { protocolVersion: connected.status.protocolVersion } : {}),
        });
    }
    return { servers, definitions, catalog, byName, statuses };
};

const ensure = async (): Promise<McpCache> => {
    if (cache) return cache;
    if (!priming) priming = build().then(result => { cache = result; return result; }).finally(() => { priming = null; });
    return priming;
};

export const refreshMcpServers = async (): Promise<McpCache> => {
    cache = null;
    return ensure();
};

export const listMcpServers = async (): Promise<McpServerConfig[]> => (await ensure()).servers;

export const getMcpStatus = async (): Promise<McpServerStatus[]> => (await ensure()).statuses;

export const getEnabledMcpToolDefinitions = async (
    opts: { planMode?: boolean } = {},
): Promise<McpToolDefinition[]> => {
    const current = await ensure();
    if (opts.planMode !== true) return current.definitions;
    return current.definitions.filter(def => {
        const hit = current.byName.get(def.function.name);
        return !!hit && mcpToolAllowedInContext(hit.server, { planMode: true });
    });
};

export const getMcpToolCatalogEntries = async (
    opts: { planMode?: boolean } = {},
): Promise<McpToolCatalogEntry[]> => {
    const defs = await getEnabledMcpToolDefinitions(opts);
    const allowed = new Set(defs.map(def => def.function.name));
    const current = await ensure();
    return current.catalog.filter(entry => allowed.has(entry.name));
};

export const getMcpServerForTool = async (fullName: string): Promise<McpServerConfig | undefined> =>
    (await ensure()).byName.get(fullName)?.server;

export const executeMcpTool = async (
    fullName: string,
    args: Record<string, unknown>,
    opts: { planMode?: boolean } = {},
): Promise<McpExecutionResult> => {
    const current = await ensure();
    const hit = current.byName.get(fullName);
    if (!hit) return { ok: false, error: `unknown MCP tool "${fullName}"` };
    if (!mcpToolAllowedInContext(hit.server, { planMode: opts.planMode })) {
        return { ok: false, error: `${hit.tool.name} is on a write-capable MCP server and is blocked in Plan Mode` };
    }
    const api = bridge();
    if (!api) return { ok: false, error: 'External MCP servers require the August Desktop app.' };
    const result = await api.callTool(hit.server.id, hit.tool.name, args, DEFAULT_CALL_TIMEOUT_MS);
    if (!result.ok) return { ok: false, error: result.error || 'MCP tool call failed' };
    const content = result.result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean } | undefined;
    const text = Array.isArray(content?.content)
        ? content!.content.map(part => (typeof part?.text === 'string' ? part.text : JSON.stringify(part))).join('\n')
        : (typeof content === 'string' ? content : JSON.stringify(content ?? ''));
    if (content?.isError === true) return { ok: false, error: text || 'MCP tool returned an error' };
    return { ok: true, content: text || '(MCP tool returned no text)' };
};

export const __resetMcpCacheForTests = (): void => { cache = null; priming = null; };
