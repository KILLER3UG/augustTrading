/**
 * AGENT BRIDGE — main-process half (the renderer half is
 * src/services/infrastructure/agentBridgeService.ts; agentBridgeCore.ts
 * explains the path and the scopes).
 *
 * An external agent (Claude Code, Codex, Gemini CLI, any MCP client, a shell
 * script) reaches August through a tiny HTTP endpoint that exists only while
 * the trader has switched "Agent access" on in Settings:
 *
 *   POST http://127.0.0.1:<port>/rpc
 *   Authorization: Bearer <token>
 *   X-August-Agent: <name>            (optional; shown in the activity feed)
 *   {"method": "tools.call", "params": {...}}
 *
 * Who may connect:
 *   - loopback sockets only (the server binds 127.0.0.1, and checks again);
 *   - a Host header naming this port on 127.0.0.1 / localhost (DNS rebinding);
 *   - NO Origin header: a browser page always sends one on a cross-origin
 *     POST, a CLI never does — so a web page cannot drive the desk;
 *   - the bearer token from <userData>/agent-bridge.json, compared in
 *     constant time. The file is the hand-off: the MCP server and the CLI
 *     (electron/agentClient/, copied to <userData>/agent/ on enable so an
 *     installed app needs no checkout) read it.
 *
 * The SCOPE ("read" or "full") is stamped here from the config file on every
 * request — the agent cannot ask for more. Main only transports: the renderer
 * runs every request through the desk's own executor.
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_PORT = 47821;
const PORT_TRIES = 10;
const MAX_BODY = 1024 * 1024;
const MAX_IN_FLIGHT = 8;
const ASK_TIMEOUT_MS = 200_000;
const CALL_TIMEOUT_MS = 60_000;
const CLIENT_FILES = ['augustBridgeClient.cjs', 'august-mcp.cjs', 'august-cli.cjs'];
/** The native Rust clients (crates/august-cli). The release pipeline builds
 *  them and electron-builder ships them as extraResources; without them the
 *  Node clients above are the whole client, exactly as before. */
const EXE = process.platform === 'win32' ? '.exe' : '';
const NATIVE_FILES = [`august-mcp${EXE}`, `august-cli${EXE}`];

/** Both native binaries in `dir`, or null. A lone half is not a client. */
function nativePairIn(dir) {
    if (!dir) return null;
    const [mcp, cli] = NATIVE_FILES.map(f => path.join(dir, f));
    try {
        return fs.statSync(mcp).isFile() && fs.statSync(cli).isFile() ? { mcp, cli } : null;
    } catch {
        return null;
    }
}

const isLoopback = (addr) => addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';

const sameSecret = (a, b) => {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * @param {{ userDataDir: string, getWindow: () => any, ipcMain: any,
 *           trustedHandle: Function, isTrustedSenderFrame: Function,
 *           nativeClientDir?: string | null }} deps
 */
function createAgentBridge(deps) {
    const configPath = path.join(deps.userDataDir, 'agent-bridge.json');
    let server = null;
    let listeningPort = null;
    let lastError = null;
    let readySender = null;
    const pending = new Map();

    const readConfig = () => {
        try {
            const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            return {
                enabled: raw.enabled === true,
                scope: raw.scope === 'full' ? 'full' : 'read',
                port: Number.isInteger(raw.port) && raw.port > 1024 && raw.port < 65536 ? raw.port : DEFAULT_PORT,
                token: typeof raw.token === 'string' && raw.token.length >= 32 ? raw.token : null,
            };
        } catch {
            return { enabled: false, scope: 'read', port: DEFAULT_PORT, token: null };
        }
    };

    const writeConfig = (cfg) => {
        fs.mkdirSync(deps.userDataDir, { recursive: true });
        const out = {
            enabled: cfg.enabled,
            scope: cfg.scope,
            port: cfg.port,
            url: listeningPort ? `http://127.0.0.1:${listeningPort}/rpc` : null,
            token: cfg.token,
            note: 'August agent bridge. Clients read url + token from here. Turn it off in August: Settings → Data → Agent access.',
        };
        const tmp = `${configPath}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, configPath);
    };

    const clientDir = path.join(deps.userDataDir, 'agent');
    /** Copy the client (MCP server + CLI) next to the config. Read through
     *  Electron's asar-aware fs, written as plain files node can run. */
    const installClient = () => {
        try {
            fs.mkdirSync(clientDir, { recursive: true });
            for (const f of CLIENT_FILES) {
                fs.writeFileSync(path.join(clientDir, f), fs.readFileSync(path.join(__dirname, 'agentClient', f)));
            }
            const shipped = nativePairIn(deps.nativeClientDir);
            if (shipped) {
                for (const src of [shipped.mcp, shipped.cli]) {
                    const dest = path.join(clientDir, path.basename(src));
                    try {
                        fs.copyFileSync(src, dest);
                    } catch (e) {
                        // An agent CLI holding the old exe open locks it on
                        // Windows. The copy already there still works, so this
                        // is not a failed install; the next enable retries.
                        if (!fs.existsSync(dest)) throw e;
                    }
                }
            }
            return true;
        } catch (e) {
            lastError = `could not install the agent client: ${e && e.message ? e.message : e}`;
            return false;
        }
    };

    const publicStatus = () => {
        const cfg = readConfig();
        // The native pair when it was installed, else the Node scripts —
        // the same preference the Tauri shell applies.
        const native = nativePairIn(clientDir);
        const mcp = native ? native.mcp : path.join(clientDir, 'august-mcp.cjs');
        const installed = fs.existsSync(mcp);
        return {
            enabled: cfg.enabled,
            scope: cfg.scope,
            listening: listeningPort !== null,
            url: listeningPort ? `http://127.0.0.1:${listeningPort}/rpc` : null,
            configPath,
            mcpPath: installed ? mcp : null,
            cliPath: installed ? (native ? native.cli : path.join(clientDir, 'august-cli.cjs')) : null,
            error: lastError,
        };
    };

    const send = (res, status, body) => {
        const text = JSON.stringify(body);
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(text);
    };

    const forward = (request, timeoutMs) => new Promise((resolve) => {
        const win = deps.getWindow();
        if (!win || win.isDestroyed() || !readySender || readySender.isDestroyed() || readySender !== win.webContents) {
            resolve({ status: 503, body: { ok: false, error: 'August is not ready — open the app window and wait for it to load' } });
            return;
        }
        const timer = setTimeout(() => {
            pending.delete(request.id);
            resolve({ status: 504, body: { ok: false, error: `August did not answer within ${Math.round(timeoutMs / 1000)}s` } });
        }, timeoutMs);
        pending.set(request.id, (payload) => {
            clearTimeout(timer);
            pending.delete(request.id);
            resolve({ status: 200, body: payload });
        });
        win.webContents.send('agent-bridge:request', request);
    });

    const handle = (req, res, cfg) => {
        // A refusal still drains the body: closing on unread bytes resets the
        // socket and the client sees ECONNRESET instead of the reason.
        const refuse = (status, body) => { req.resume(); send(res, status, body); };
        if (!isLoopback(req.socket.remoteAddress)) return refuse(403, { ok: false, error: 'loopback only' });
        const host = String(req.headers.host || '').toLowerCase();
        if (host !== `127.0.0.1:${listeningPort}` && host !== `localhost:${listeningPort}`) return refuse(403, { ok: false, error: 'bad host' });
        if (req.headers.origin) return refuse(403, { ok: false, error: 'browser requests are refused' });
        if (req.method !== 'POST' || req.url !== '/rpc') return refuse(404, { ok: false, error: 'POST /rpc' });
        const auth = String(req.headers.authorization || '');
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        if (!cfg.token || !sameSecret(token, cfg.token)) return refuse(401, { ok: false, error: 'bad or missing token — read it from agent-bridge.json' });
        if (pending.size >= MAX_IN_FLIGHT) return refuse(429, { ok: false, error: 'too many requests in flight' });

        let size = 0;
        const chunks = [];
        let aborted = false;
        req.on('data', (c) => {
            size += c.length;
            if (size > MAX_BODY) {
                aborted = true;
                send(res, 413, { ok: false, error: 'body over 1 MB' });
                req.destroy();
                return;
            }
            chunks.push(c);
        });
        req.on('end', () => {
            if (aborted) return;
            let body;
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return send(res, 400, { ok: false, error: 'body is not JSON' }); }
            if (!body || typeof body !== 'object') return send(res, 400, { ok: false, error: 'body must be an object' });
            // Re-read the scope per request: a downgrade in Settings applies at once.
            const live = readConfig();
            if (!live.enabled) return send(res, 403, { ok: false, error: 'Agent access is off in August' });
            const agentHeader = String(req.headers['x-august-agent'] || '');
            const request = {
                id: crypto.randomUUID(),
                method: typeof body.method === 'string' ? body.method : '',
                params: body.params && typeof body.params === 'object' ? body.params : {},
                agent: agentHeader || (typeof body.agent === 'string' ? body.agent : ''),
                scope: live.scope,
            };
            const timeout = request.method === 'desk.ask' ? ASK_TIMEOUT_MS : CALL_TIMEOUT_MS;
            void forward(request, timeout).then(({ status, body: out }) => {
                // The renderer's id is internal: the agent gets {ok, result|error}.
                const rest = { ...(out || {}) };
                delete rest.id;
                send(res, status, rest);
            });
        });
    };

    const stop = () => new Promise((resolve) => {
        if (!server) { listeningPort = null; resolve(); return; }
        const s = server;
        server = null;
        listeningPort = null;
        s.close(() => resolve());
        if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
    });

    const listenOn = (port) => new Promise((resolve, reject) => {
        const s = http.createServer((req, res) => handle(req, res, readConfig()));
        s.requestTimeout = ASK_TIMEOUT_MS + 10_000;
        s.once('error', reject);
        s.listen(port, '127.0.0.1', () => { s.removeListener('error', reject); resolve(s); });
    });

    const start = async () => {
        await stop();
        lastError = null;
        const cfg = readConfig();
        if (!cfg.enabled) { writeConfig(cfg); return; }
        if (!cfg.token) cfg.token = crypto.randomBytes(32).toString('hex');
        installClient();
        for (let i = 0; i < PORT_TRIES; i += 1) {
            try {
                server = await listenOn(cfg.port + i);
                listeningPort = cfg.port + i;
                break;
            } catch (e) {
                if (!e || e.code !== 'EADDRINUSE') { lastError = String(e && e.message || e); break; }
            }
        }
        if (!server && !lastError) lastError = `ports ${cfg.port}–${cfg.port + PORT_TRIES - 1} are all in use`;
        writeConfig(cfg);
    };

    deps.ipcMain.on('agent-bridge:ready', (event) => {
        if (!deps.isTrustedSenderFrame(event)) return;
        readySender = event.sender;
    });

    deps.ipcMain.on('agent-bridge:response', (event, payload) => {
        if (!deps.isTrustedSenderFrame(event)) return;
        const id = payload && typeof payload.id === 'string' ? payload.id : '';
        const done = pending.get(id);
        if (done) done(payload);
    });

    deps.trustedHandle('agent-bridge:status', () => publicStatus(), () => null);

    deps.trustedHandle('agent-bridge:configure', async (_event, opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        const cfg = readConfig();
        if (typeof o.enabled === 'boolean') cfg.enabled = o.enabled;
        if (o.scope === 'read' || o.scope === 'full') cfg.scope = o.scope;
        if (o.rotate === true || !cfg.token) cfg.token = crypto.randomBytes(32).toString('hex');
        writeConfig(cfg);
        // Scope and token are read from the file on every request, so only
        // switching access on or off touches the listener — a live agent's
        // kept-alive connection survives a downgrade or a rotation (and gets
        // the new answer on its next call).
        if (cfg.enabled !== (listeningPort !== null)) await start();
        return publicStatus();
    }, () => null);

    return {
        start: () => start().catch((e) => { lastError = String(e && e.message || e); }),
        stop,
        configPath,
    };
}

module.exports = { createAgentBridge, DEFAULT_PORT };
