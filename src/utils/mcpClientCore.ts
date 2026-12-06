/**
 * mcpClientCore — pure config/name/redaction rules for outbound MCP servers.
 *
 * No React, DOM, window, storage or network: the host owns the sockets, the
 * service owns persistence, and this module owns what a valid server is, how a
 * tool is named, and what may leave the device in a backup.
 */

export type McpTransport = 'stdio' | 'http';

export interface McpServerConfig {
    id: string;
    name: string;
    transport: McpTransport;
    /** stdio only. */
    command?: string;
    args?: string[];
    /** stdio only; values are secrets and never leave the device unredacted. */
    env?: Record<string, string>;
    /** http only. */
    url?: string;
    /** http only; values may be bearer tokens and are redacted on export. */
    headers?: Record<string, string>;
    enabled: boolean;
    /** When false, Plan Mode may not call this server. */
    allowWrites: boolean;
}

export interface McpDiscoveredTool {
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
}

export interface McpServerStatus {
    id: string;
    name: string;
    transport: McpTransport;
    status: 'connecting' | 'connected' | 'error' | 'disconnected';
    toolCount: number;
    protocolVersion?: string;
    error?: string;
}

export const MCP_TOOL_PREFIX = 'mcp__';
export const MCP_TOOL_NAME_MAX = 64;

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

const safeStringRecord = (value: unknown): value is Record<string, string> =>
    !!value
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.values(value).every(v => typeof v === 'string');

const localHost = (hostname: string): boolean => {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1' || host === '0.0.0.0') return true;
    if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    return /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host);
};

export const mcpServerSlug = (id: string): string => {
    const clean = String(id || '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');
    return clean || 'server';
};

const fnv1a = (text: string): string => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
};

const slugPart = (value: string): string =>
    String(value || '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '') || 'tool';

/** `mcp__<serverSlug>__<toolSlug>`, OpenAI/Anthropic-safe and ≤ 64 chars. */
export const makeMcpToolName = (serverId: string, toolName: string): string => {
    const server = mcpServerSlug(serverId).replace(/-/g, '_');
    const tool = slugPart(toolName);
    const full = `${MCP_TOOL_PREFIX}${server}__${tool}`;
    if (full.length <= MCP_TOOL_NAME_MAX) return full;
    const suffix = fnv1a(full);
    return `${full.slice(0, MCP_TOOL_NAME_MAX - suffix.length - 1)}_${suffix}`;
};

export const parseMcpToolName = (fullName: string): { serverSlug: string; toolSlug: string } | null => {
    const match = /^mcp__(.+?)__(.+)$/.exec(String(fullName || ''));
    return match ? { serverSlug: match[1], toolSlug: match[2] } : null;
};

export type McpConfigValidation =
    | { ok: true; config: McpServerConfig }
    | { ok: false; error: string };

/** Validate a config before it can be saved or connected. */
export const validateMcpServerConfig = (raw: unknown): McpConfigValidation => {
    const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<McpServerConfig>;
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!id) return { ok: false, error: 'An MCP server needs an id.' };
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return { ok: false, error: 'The MCP server id may use letters, digits, - and _ only.' };
    if (!name) return { ok: false, error: 'An MCP server needs a name.' };
    const transport: McpTransport = input.transport === 'http' ? 'http' : 'stdio';
    const allowWrites = input.allowWrites === true;
    if (transport === 'stdio') {
        const command = typeof input.command === 'string' ? input.command.trim() : '';
        if (!command) return { ok: false, error: 'A stdio MCP server needs a command.' };
        if (/[&|;<>`$]/.test(command)) return { ok: false, error: 'The stdio command may not contain shell metacharacters.' };
        if (input.args !== undefined && (!Array.isArray(input.args) || !input.args.every(v => typeof v === 'string'))) {
            return { ok: false, error: 'stdio args must be an array of strings.' };
        }
        if (input.env !== undefined && !safeStringRecord(input.env)) {
            return { ok: false, error: 'stdio env must be an object of string values.' };
        }
        return {
            ok: true,
            config: {
                id, name, transport, command, allowWrites,
                enabled: input.enabled !== false,
                ...(input.args ? { args: [...input.args] } : {}),
                ...(input.env ? { env: { ...input.env } } : {}),
            },
        };
    }
    const url = typeof input.url === 'string' ? input.url.trim() : '';
    if (!url) return { ok: false, error: 'An HTTP MCP server needs a URL.' };
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return { ok: false, error: 'The MCP URL is not valid.' };
    }
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && localHost(parsed.hostname))) {
        return { ok: false, error: 'MCP servers must use HTTPS. HTTP is allowed only on localhost or a private LAN address.' };
    }
    if (parsed.username || parsed.password || parsed.hash) {
        return { ok: false, error: 'The MCP URL may not include credentials or a fragment.' };
    }
    if (input.headers !== undefined && !safeStringRecord(input.headers)) {
        return { ok: false, error: 'HTTP headers must be an object of string values.' };
    }
    return {
        ok: true,
        config: {
            id, name, transport, url: parsed.toString(), allowWrites,
            enabled: input.enabled !== false,
            ...(input.headers ? { headers: { ...input.headers } } : {}),
        },
    };
};

/** A write-capable server is refused in Plan Mode; read-only servers remain. */
export const mcpToolAllowedInContext = (
    server: Pick<McpServerConfig, 'allowWrites'>,
    context: { planMode?: boolean } = {},
): boolean => !(context.planMode === true && server.allowWrites === true);

/** Backup shape: header/env NAMES stay, every VALUE is replaced. */
export const redactMcpServersForExport = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    return value.map(raw => {
        if (!raw || typeof raw !== 'object') return raw;
        const server = raw as McpServerConfig;
        const redact = (record: unknown): Record<string, string> | undefined => {
            if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
            return Object.fromEntries(Object.keys(record as Record<string, unknown>).map(key => [key, '']));
        };
        return {
            ...server,
            ...(server.env ? { env: redact(server.env) } : {}),
            ...(server.headers ? { headers: redact(server.headers) } : {}),
        };
    });
};
