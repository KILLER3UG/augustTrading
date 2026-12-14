#!/usr/bin/env node
/**
 * august — August's desk from a shell (any agent that can run a command, or
 * the trader). Same bridge and same rules as august-mcp.cjs.
 *
 *   npm run august -- status
 *   npm run august -- tools                    list the desk tools this access allows
 *   npm run august -- tools get_key_levels     one tool's schema
 *   npm run august -- call get_key_levels '{"symbol":"BTCUSDT","interval":"4h"}'
 *   npm run august -- call memory_search query="btc funding"
 *   npm run august -- ask "Give me an ETH plan for the London open"
 *   npm run august -- read 5
 *
 * Flags: --agent <name> (shown in August's activity feed), --session <id>
 * (holds and skill reviews carry across calls with the same id), --json.
 * Exit code 1 on a refusal or error, 2 on a HELD commit.
 */
const { callBridge, findBridge } = require('./augustBridgeClient.cjs');

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
    const i = argv.indexOf(`--${name}`);
    if (i < 0) return fallback;
    const v = argv[i + 1];
    argv.splice(i, 2);
    return v;
};
const asJson = (() => { const i = argv.indexOf('--json'); if (i < 0) return false; argv.splice(i, 1); return true; })();
const agent = flag('agent', process.env.AUGUST_AGENT_NAME || 'august-cli');
const session = flag('session', process.env.AUGUST_SESSION || 'cli');
const [cmd, ...rest] = argv;

const out = (v) => process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}\n`);

/** JSON object, or key=value pairs (values parsed as JSON when they parse). */
const parseArgs = (parts) => {
    if (parts.length === 1 && parts[0].trim().startsWith('{')) return JSON.parse(parts[0]);
    const o = {};
    for (const p of parts) {
        const eq = p.indexOf('=');
        if (eq < 1) throw new Error(`argument "${p}" is not key=value (or pass one JSON object)`);
        const k = p.slice(0, eq);
        const raw = p.slice(eq + 1);
        try { o[k] = JSON.parse(raw); } catch { o[k] = raw; }
    }
    return o;
};

const USAGE = `usage: august <status|tools [name]|call <tool> [json|key=value…]|ask "<message>"|read [n]|where> [--agent name] [--session id] [--json]`;

async function main() {
    switch (cmd) {
        case 'where': {
            const b = findBridge();
            return out('error' in b ? b.error : `${b.url}  (from ${b.source})`);
        }
        case 'status': return out(await callBridge('status', {}, { agent }));
        case 'tools': {
            const r = await callBridge('tools.list', {}, { agent });
            if (rest[0]) {
                const t = r.tools.find(x => x.name === rest[0]);
                if (!t) throw new Error(`no tool "${rest[0]}" under "${r.scope}" access`);
                return out(t);
            }
            if (asJson) return out(r);
            out(`${r.tools.length} desk tools under "${r.scope}" access:`);
            for (const t of r.tools) out(`  ${t.name.padEnd(28)} ${String(t.kind || '').padEnd(8)} ${String(t.description || '').split(/(?<=\.)\s/)[0].slice(0, 110)}`);
            return undefined;
        }
        case 'call': {
            const [name, ...a] = rest;
            if (!name) throw new Error('call needs a tool name');
            const r = await callBridge('tools.call', { name, arguments: a.length ? parseArgs(a) : {}, session }, { agent });
            if (asJson) out(r); else out(r.held ? `HELD — not committed yet. Read this, then call again to commit.\n\n${r.content}` : r.content);
            if (r.held) process.exitCode = 2;
            else if (!r.ok) process.exitCode = 1;
            return undefined;
        }
        case 'ask': {
            const message = rest.join(' ').trim();
            if (!message) throw new Error('ask needs a message');
            const r = await callBridge('desk.ask', { message }, { agent });
            if (asJson) return out(r);
            return out(r.pending ? `August is still working (thread ${r.sessionId}). Run: august read` : r.reply);
        }
        case 'read': {
            const r = await callBridge('desk.read', { last: Number(rest[0]) || 10 }, { agent });
            if (asJson) return out(r);
            for (const e of r.entries) out(`── ${e.role}${e.notice ? ' (notice)' : ''}\n${e.text}\n`);
            return undefined;
        }
        default:
            out(USAGE);
            process.exitCode = cmd ? 1 : 0;
            return undefined;
    }
}

main().catch((e) => {
    process.stderr.write(`august: ${e.message}\n`);
    process.exitCode = 1;
});
