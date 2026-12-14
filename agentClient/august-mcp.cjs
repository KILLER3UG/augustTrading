#!/usr/bin/env node
/**
 * august-mcp — August's desk as an MCP server (stdio), for any agent CLI that
 * speaks the Model Context Protocol: Claude Code, Codex, Gemini CLI, Cursor…
 *
 *   claude mcp add august -- node <repo>/august-mcp.cjs
 *
 * It is a thin translator. Each MCP tool call becomes one request to the
 * running desktop app's agent bridge (crates/august-runtime/src/agent_bridge.rs), which runs it
 * through the desk's own executor under the access the TRADER chose in
 * Settings → Data → Agent access ("read" or "full"). Nothing here decides what
 * an agent may do.
 *
 * Tools: every desk tool the bridge lists, plus
 *   august_status   who and what is connected
 *   august_ask      ask August itself (it answers in the desk thread)
 *   august_read     read the latest entries of the desk thread
 *
 * The tool list is fetched from the app on each tools/list, so it follows
 * the app's version and the trader's scope. If the app is closed the server
 * still starts (the helpers explain how to connect).
 */
const { callBridge } = require('./augustBridgeClient.cjs');

const SERVER = { name: 'august', version: '1.0.0' };
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SESSION = `mcp-${process.pid}-${Date.now().toString(36)}`;
let agentName = process.env.AUGUST_AGENT_NAME || 'mcp client';

const INSTRUCTIONS = [
    'August is the trader\'s local trading desk. These tools run inside the August desktop app with the trader\'s notebook, journal and live market data.',
    'The app places no exchange orders: signals, plans, watches, triggers and paper orders are the outputs. The trader decides.',
    'Chart drawings, plan cards (present_trade) and price watches run inside August’s own turn: ask for them with august_ask.',
    'emit_signal may come back HELD with the trader\'s own rules or the desk\'s recall record. Read the hold, then call again to commit (or change the call).',
    'skill_manage needs skill_index first (an earlier call) and skill_view of the target; pass the if_version it showed.',
    'Use august_ask to have August itself reason over the desk (it answers in the thread the trader sees).',
].join('\n');

const HELPERS = [
    {
        name: 'august_status',
        description: 'Check the connection to August: the trader\'s user, the chart symbol, the access scope (read or full) and how many desk tools are available.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'august_ask',
        description: 'Ask August itself. The message becomes a turn in the desk thread the trader sees; August answers with its own seat, notebook and tools, and the reply is returned. Needs "full" access. Takes up to ~3 minutes; if it is still working, the result says pending — call august_read later.',
        inputSchema: {
            type: 'object',
            properties: {
                message: { type: 'string', description: 'What to ask August, e.g. "Give me a BTC 4h plan with trigger, invalidation and targets."' },
                timeoutMs: { type: 'number', description: 'How long to wait for the reply (10000–170000, default 170000).' },
            },
            required: ['message'],
            additionalProperties: false,
        },
    },
    {
        name: 'august_read',
        description: 'Read the latest entries of a desk thread (the one on screen by default).',
        inputSchema: {
            type: 'object',
            properties: {
                last: { type: 'number', description: 'How many entries (1–50, default 10).' },
                sessionId: { type: 'string', description: 'A thread id from an earlier result; omit for the thread on screen.' },
            },
            additionalProperties: false,
        },
    },
];

const write = (msg) => { process.stdout.write(`${JSON.stringify(msg)}\n`); };
const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
const text = (t, isError = false) => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t, null, 2) }], isError });

const listTools = async () => {
    try {
        const r = await callBridge('tools.list', {}, { agent: agentName, timeoutMs: 20_000 });
        const desk = (r.tools || []).map(t => ({
            name: t.name,
            description: `${t.description || ''}${t.kind ? ` [${t.kind}]` : ''}`.trim(),
            inputSchema: t.parameters && t.parameters.type === 'object' ? t.parameters : { type: 'object', properties: {} },
        }));
        return [...HELPERS, ...desk];
    } catch (e) {
        process.stderr.write(`[august-mcp] tools.list: ${e.message}\n`);
        return HELPERS;
    }
};

const callTool = async (name, args) => {
    try {
        if (name === 'august_status') return text(await callBridge('status', {}, { agent: agentName, timeoutMs: 20_000 }));
        if (name === 'august_ask') {
            const r = await callBridge('desk.ask', { message: String(args.message || ''), timeoutMs: args.timeoutMs }, { agent: agentName });
            if (r.pending) return text(`August is still working in thread ${r.sessionId}. Call august_read in a minute for the reply.`);
            return text(r.error ? `${r.reply}\n\n(error: ${r.error})` : r.reply, !!r.error);
        }
        if (name === 'august_read') return text(await callBridge('desk.read', { last: args.last, sessionId: args.sessionId }, { agent: agentName, timeoutMs: 20_000 }));
        const r = await callBridge('tools.call', { name, arguments: args, session: SESSION }, { agent: agentName, timeoutMs: 70_000 });
        if (r.held) return text(`HELD — ${name} was NOT committed yet.\n\n${r.content}\n\nRead this, then call ${name} again to commit (with the same or changed arguments).`);
        return text(r.content, !r.ok);
    } catch (e) {
        return text(e.message, true);
    }
};

const onMessage = async (msg) => {
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;
    switch (method) {
        case 'initialize': {
            const asked = params && params.protocolVersion;
            if (params && params.clientInfo && params.clientInfo.name && !process.env.AUGUST_AGENT_NAME) agentName = String(params.clientInfo.name);
            return reply(id, {
                protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
                capabilities: { tools: { listChanged: false } },
                serverInfo: SERVER,
                instructions: INSTRUCTIONS,
            });
        }
        case 'ping': return reply(id, {});
        case 'tools/list': return reply(id, { tools: await listTools() });
        case 'tools/call': {
            const name = params && params.name;
            const args = (params && params.arguments && typeof params.arguments === 'object') ? params.arguments : {};
            return reply(id, await callTool(String(name || ''), args));
        }
        case 'resources/list': return reply(id, { resources: [] });
        case 'prompts/list': return reply(id, { prompts: [] });
        default:
            if (isRequest) return fail(id, -32601, `method not found: ${method}`);
            return undefined; // notifications (initialized, cancelled…) need no answer
    }
};

let buffer = '';
let inFlight = 0;
let ended = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { fail(null, -32700, 'parse error'); continue; }
        inFlight += 1;
        void onMessage(msg).catch((e) => {
            if (msg && msg.id !== undefined) fail(msg.id, -32603, e && e.message ? e.message : String(e));
        }).finally(() => {
            inFlight -= 1;
            if (ended && inFlight === 0) process.exit(0);
        });
    }
});
// The client closed stdin: answer what is in flight, then leave.
process.stdin.on('end', () => {
    ended = true;
    if (inFlight === 0) process.exit(0);
});
