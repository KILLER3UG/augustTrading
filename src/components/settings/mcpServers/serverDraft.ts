import {
    mcpServerSlug,
    validateMcpServerConfig,
    type McpServerConfig,
    type McpTransport,
} from '../../../utils/mcpClientCore';

/** A server as it is typed in the form. */
export interface ServerDraft {
    /** Missing for a new server. */
    id?: string;
    name: string;
    transport: McpTransport;
    command: string;
    args: string;
    /** `KEY=value`, one per line. Secrets are never shown again, so empty means "keep what is saved". */
    env: string;
    url: string;
    /** Empty keeps the saved token, as with `env`. */
    token: string;
    allowWrites: boolean;
    enabled: boolean;
}

export const emptyDraft = (): ServerDraft => ({
    name: '',
    transport: 'stdio',
    command: '',
    args: '',
    env: '',
    url: '',
    token: '',
    allowWrites: false,
    enabled: true,
});

export const draftOf = (server: McpServerConfig): ServerDraft => ({
    ...emptyDraft(),
    id: server.id,
    name: server.name,
    transport: server.transport,
    command: server.command ?? '',
    args: (server.args ?? []).join(' '),
    url: server.url ?? '',
    allowWrites: server.allowWrites,
    enabled: server.enabled,
});

/** Lines without a key or a value are left out. */
const parsePairs = (text: string): Record<string, string> => {
    const pairs: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
        const at = line.indexOf('=');
        const key = line.slice(0, Math.max(at, 0)).trim();
        const value = line.slice(at + 1).trim();
        if (key && value) pairs[key] = value;
    }
    return pairs;
};

/** The checked settings of a draft. `existing` is the saved server that it changes. */
export const configOf = (draft: ServerDraft, existing?: McpServerConfig): ReturnType<typeof validateMcpServerConfig> => {
    const token = draft.token.trim();
    const connection = draft.transport === 'stdio'
        ? {
            command: draft.command,
            args: draft.args.split(/\s+/).filter(Boolean),
            env: draft.env.trim() ? parsePairs(draft.env) : existing?.env,
        }
        : {
            url: draft.url,
            headers: token ? { ...existing?.headers, Authorization: `Bearer ${token}` } : existing?.headers,
        };
    return validateMcpServerConfig({
        id: draft.id || `mcp-${mcpServerSlug(draft.name)}-${Date.now().toString(36).slice(-4)}`,
        name: draft.name,
        transport: draft.transport,
        ...connection,
        allowWrites: draft.allowWrites,
        enabled: draft.enabled,
    });
};
