'use strict';

/**
 * mcpHost — the Electron-main MCP JSON-RPC 2.0 client.
 *
 * Dependency-free on purpose: the protocol is small and the desktop shell must
 * not add a runtime package for it. Two transports:
 *   stdio  spawn(command, args, {shell:false}) with newline-delimited JSON-RPC
 *          over stdout, a strict base environment plus the configured pairs.
 *   http   POST to a Streamable HTTP `/mcp` URL through the shared provider URL
 *          policy and its manual redirect walker, carrying `Mcp-Session-Id`.
 *
 * The renderer never sees a secret: status rows carry no headers or env values,
 * and no log line prints one. The renderer's CSP is irrelevant here — main does
 * the network call, so a loopback http MCP server is reachable without opening
 * the chrome's `connect-src` to plain HTTP.
 */

const { spawn } = require('child_process');
const policy = require('../shared/providerRequestPolicy.cjs');

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_TOOL_PAGES = 10;
const PRIMARY_PROTOCOL = '2025-03-26';
const FALLBACK_PROTOCOL = '2024-11-05';

/** Read a response body while enforcing the byte ceiling INCREMENTALLY. The
 *  old check ran after `await response.text()`, so a hostile or broken server
 *  could make main buffer an unbounded body before the length was ever
 *  inspected. Throws as soon as the cap is crossed. */
const readBodyCapped = async (response, cap) => {
    const body = response.body;
    if (!body || typeof body.getReader !== 'function') {
        const text = await response.text();
        if (text.length > cap) throw new Error(`MCP response exceeded ${cap} bytes`);
        return text;
    }
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value && typeof value.byteLength === 'number' ? value.byteLength : 0;
            if (bytes > cap) throw new Error(`MCP response exceeded ${cap} bytes`);
            text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
    } finally {
        try { await reader.cancel(); } catch { /* already closed */ }
    }
    return text;
};

const BASE_ENV_KEYS = [
    'PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'windir', 'COMSPEC', 'PATHEXT',
    'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'SHELL', 'TERM', 'LANG', 'LC_ALL',
];

const asObject = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const asString = value => (typeof value === 'string' ? value : '');

const safeError = error => (error instanceof Error ? error.message : String(error || 'unknown error'));

const commandIsSafe = command => {
    const text = command.trim();
    return text.length > 0 && !/[&|;<>`$]/.test(text);
};

const makeEnv = configured => {
    const out = {};
    for (const key of BASE_ENV_KEYS) {
        if (typeof process.env[key] === 'string') out[key] = process.env[key];
    }
    for (const [key, value] of Object.entries(asObject(configured))) {
        if (typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out[key] = value;
    }
    return out;
};

const parseRpcBody = (text, contentType, id) => {
    if (!text.trim()) return null;
    if (/text\/event-stream/i.test(contentType)) {
        for (const block of text.split(/\r?\n\r?\n/)) {
            const data = block
                .split(/\r?\n/)
                .filter(line => line.startsWith('data:'))
                .map(line => line.slice(5).trimStart())
                .join('\n')
                .trim();
            if (!data || data === '[DONE]') continue;
            try {
                const message = JSON.parse(data);
                if (message && message.id === id) return message;
            } catch { /* a non-JSON event is not our reply */ }
        }
        return null;
    }
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
};

const createMcpHost = (opts = {}) => {
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const servers = new Map();

    const publicStatus = state => ({
        id: state.config.id,
        name: state.config.name,
        transport: state.config.transport,
        status: state.status,
        toolCount: state.tools.length,
        ...(state.protocolVersion ? { protocolVersion: state.protocolVersion } : {}),
        ...(state.error ? { error: state.error } : {}),
    });

    const rejectPending = (state, error) => {
        for (const pending of state.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(error instanceof Error ? error : new Error(String(error)));
        }
        state.pending.clear();
    };

    const handleMessage = (state, message) => {
        if (!message || typeof message !== 'object') return;
        if (message.id === undefined || message.id === null) return;
        const pending = state.pending.get(message.id);
        if (!pending) return;
        state.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) {
            pending.reject(new Error(asString(message.error.message) || `MCP error ${message.error.code ?? ''}`.trim()));
            return;
        }
        pending.resolve(message.result);
    };

    const request = (state, method, params, timeoutMs = DEFAULT_TIMEOUT_MS) => new Promise((resolve, reject) => {
        const id = ++state.nextId;
        const timer = setTimeout(() => {
            state.pending.delete(id);
            reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, Math.max(1_000, timeoutMs));
        state.pending.set(id, { resolve, reject, timer });
        const message = { jsonrpc: '2.0', id, method, params: params ?? {} };
        try {
            if (state.config.transport === 'stdio') {
                state.child.stdin.write(`${JSON.stringify(message)}\n`);
            } else {
                void postHttp(state, message, timeoutMs).catch(error => {
                    const pending = state.pending.get(id);
                    if (!pending) return;
                    state.pending.delete(id);
                    clearTimeout(pending.timer);
                    pending.reject(error);
                });
            }
        } catch (error) {
            state.pending.delete(id);
            clearTimeout(timer);
            reject(error);
        }
    });

    const notify = (state, method, params) => {
        const message = { jsonrpc: '2.0', method, params: params ?? {} };
        try {
            if (state.config.transport === 'stdio') state.child.stdin.write(`${JSON.stringify(message)}\n`);
            else void postHttp(state, message, DEFAULT_TIMEOUT_MS).catch(() => { /* notification ack loss is not fatal */ });
        } catch { /* a dead child is handled by its exit listener */ }
    };

    const postHttp = async (state, message, timeoutMs) => {
        if (typeof fetchImpl !== 'function') throw new Error('HTTP MCP requires a fetch implementation');
        const url = policy.normalizeProviderUrl(state.config.url);
        const headers = {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
        };
        // A redacted backup restores header NAMES with empty values; sending a
        // blank Authorization is worse than sending none.
        for (const [name, value] of Object.entries(asObject(state.config.headers))) {
            if (typeof value === 'string' && value !== '') headers[name] = value;
        }
        if (state.sessionId) headers['Mcp-Session-Id'] = state.sessionId;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.max(1_000, timeoutMs));
        try {
            const response = await policy.fetchFollowingSafeRedirects(async (target, targetInit) => {
                // Same guard as the provider transport: the MCP server is a
                // URL the trader configured, and its NAME must not resolve
                // inward. A loopback MCP server stays usable.
                await policy.assertSafeResolvedUrl(target, { allowLoopback: policy.isLocalBaseUrl(state.config.url) });
                return fetchImpl(target, targetInit);
            }, url, {
                method: 'POST',
                headers,
                body: JSON.stringify(message),
                signal: controller.signal,
            });
            const session = response.headers.get('mcp-session-id');
            if (session) state.sessionId = session;
            if (message.id === undefined) {
                await readBodyCapped(response, MAX_RESPONSE_BYTES).catch(() => '');
                return null;
            }
            const text = await readBodyCapped(response, MAX_RESPONSE_BYTES);
            if (!response.ok) throw new Error(`MCP HTTP ${response.status}`);
            const parsed = parseRpcBody(text, response.headers.get('content-type') || '', message.id);
            if (!parsed) throw new Error('MCP HTTP response carried no matching JSON-RPC reply');
            handleMessage(state, parsed);
            return parsed.result;
        } finally {
            clearTimeout(timer);
        }
    };

    const listTools = async id => {
        const state = servers.get(asString(id));
        if (!state || state.status !== 'connected') return { ok: false, error: 'MCP server is not connected' };
        const tools = [];
        let cursor;
        for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
            const result = await request(state, 'tools/list', cursor ? { cursor } : {});
            const rows = Array.isArray(result?.tools) ? result.tools : [];
            tools.push(...rows);
            cursor = typeof result?.nextCursor === 'string' ? result.nextCursor : undefined;
            if (!cursor) break;
        }
        state.tools = tools;
        return { ok: true, tools };
    };

    const initialize = async state => {
        for (const protocolVersion of [PRIMARY_PROTOCOL, FALLBACK_PROTOCOL]) {
            try {
                const result = await request(state, 'initialize', {
                    protocolVersion,
                    capabilities: {},
                    // Read the real app version so an MCP server sees the build
                    // it is talking to, not a literal that drifts every release.
                    clientInfo: { name: 'August Trading', version: require('../package.json').version },
                });
                state.protocolVersion = asString(result?.protocolVersion) || protocolVersion;
                notify(state, 'notifications/initialized');
                return;
            } catch (error) {
                if (protocolVersion === PRIMARY_PROTOCOL) continue;
                throw error;
            }
        }
    };

    const connectServer = async config => {
        const id = asString(config?.id).trim();
        const name = asString(config?.name).trim();
        const transport = config?.transport === 'http' ? 'http' : 'stdio';
        if (!id || !name) return { ok: false, error: 'MCP server needs an id and a name' };
        if (servers.has(id)) await disconnectServer(id);
        if (transport === 'stdio' && !commandIsSafe(asString(config.command))) {
            return { ok: false, error: 'MCP stdio command is empty or contains shell metacharacters' };
        }
        if (transport === 'http') {
            try {
                policy.normalizeProviderUrl(asString(config.url));
            } catch (error) {
                return { ok: false, error: safeError(error) };
            }
        }
        const state = {
            config: {
                ...config,
                id,
                name,
                transport,
                env: asObject(config.env),
                headers: asObject(config.headers),
            },
            status: 'connecting',
            tools: [],
            pending: new Map(),
            nextId: 0,
            sessionId: undefined,
            protocolVersion: undefined,
            child: null,
            stdout: '',
            stderr: '',
            error: undefined,
        };
        servers.set(id, state);
        try {
            if (transport === 'stdio') {
                const args = Array.isArray(config.args) ? config.args.map(String) : [];
                state.child = spawn(asString(config.command), args, {
                    shell: false,
                    stdio: ['pipe', 'pipe', 'pipe'],
                    env: makeEnv(config.env),
                    windowsHide: true,
                });
                state.child.stdout.setEncoding('utf8');
                state.child.stdout.on('data', chunk => {
                    state.stdout += chunk;
                    if (state.stdout.length > MAX_RESPONSE_BYTES) {
                        state.stdout = '';
                        state.error = 'MCP stdio output exceeded the response cap';
                        try { state.child.kill(); } catch { /* already gone */ }
                        return;
                    }
                    const lines = state.stdout.split('\n');
                    state.stdout = lines.pop() ?? '';
                    for (const line of lines) {
                        if (!line.trim()) continue;
                        try { handleMessage(state, JSON.parse(line)); } catch { /* non-JSON banner */ }
                    }
                });
                state.child.stderr.setEncoding('utf8');
                state.child.stderr.on('data', chunk => {
                    state.stderr = `${state.stderr}${chunk}`.slice(-4_000);
                });
                state.child.on('error', error => {
                    state.status = 'error';
                    state.error = safeError(error);
                    rejectPending(state, error);
                });
                state.child.on('exit', code => {
                    if (state.status === 'connected') {
                        state.status = 'disconnected';
                        state.error = `MCP server exited${code === null ? '' : ` (${code})`}`;
                    }
                    rejectPending(state, new Error(state.error || 'MCP server exited'));
                });
            }
            await initialize(state);
            // listTools refuses anything not already connected, so the status
            // must be live before discovery — and a failed discovery is a
            // failed connect, not a 0-tool success.
            state.status = 'connected';
            const listed = await listTools(id);
            if (!listed.ok) throw new Error(listed.error || 'MCP tool discovery failed');
            return { ok: true, status: publicStatus(state) };
        } catch (error) {
            state.status = 'error';
            state.error = safeError(error);
            try { state.child?.kill(); } catch { /* already gone */ }
            rejectPending(state, error);
            return { ok: false, error: state.error };
        }
    };

    const disconnectServer = async id => {
        const state = servers.get(asString(id));
        if (!state) return { ok: true };
        state.status = 'disconnected';
        rejectPending(state, new Error('MCP server disconnected'));
        if (state.child) {
            try { state.child.stdin.destroy(); } catch { /* already closed */ }
            try { state.child.kill(); } catch { /* already gone */ }
        }
        servers.delete(state.config.id);
        return { ok: true };
    };

    const disconnectAll = async () => {
        for (const id of [...servers.keys()]) await disconnectServer(id);
    };

    const callTool = async (id, toolName, args, timeoutMs) => {
        const state = servers.get(asString(id));
        if (!state || state.status !== 'connected') return { ok: false, error: 'MCP server is not connected' };
        const name = asString(toolName).trim();
        if (!name) return { ok: false, error: 'MCP tool name is required' };
        try {
            const result = await request(state, 'tools/call', {
                name,
                arguments: asObject(args),
            }, timeoutMs ?? DEFAULT_TIMEOUT_MS);
            return { ok: true, result };
        } catch (error) {
            return { ok: false, error: safeError(error) };
        }
    };

    return {
        connectServer,
        disconnectServer,
        disconnectAll,
        listTools,
        callTool,
        getStatus: () => [...servers.values()].map(publicStatus),
    };
};

module.exports = { createMcpHost, DEFAULT_TIMEOUT_MS, MAX_RESPONSE_BYTES };
