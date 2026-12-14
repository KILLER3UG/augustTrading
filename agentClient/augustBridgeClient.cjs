/**
 * augustBridgeClient — the one client for August's agent bridge, shared by
 * august-mcp.cjs (MCP over stdio, for agent CLIs) and august-cli.cjs (a shell
 * command). These three files ship inside the app (electron/**) and main
 * copies them to <userData>/agent/ when Agent access is switched on, so the
 * connect command works on an installed app with no checkout.
 *
 * Where the endpoint is: the desktop app writes `agent-bridge.json` (url +
 * token) into its userData folder when the trader switches Agent access on
 * (crates/august-runtime/src/agent_bridge.rs). Lookup order:
 *   1. AUGUST_BRIDGE_URL + AUGUST_BRIDGE_TOKEN
 *   2. AUGUST_BRIDGE_CONFIG=<path to agent-bridge.json>
 *   3. the folder above this file — the copy main installs at <userData>/agent/
 *   4. the Tauri app's folder ("com.augusttrading.desktop"), the installed
 *      Electron app's ("August Trading"), the dev build's ("august-trading")
 *      and the older product names — whichever is switched on and newest.
 *      The native crates/august-cli discovery reads the same list.
 * Node 18+ (global fetch). No dependencies.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_DIRS = ['com.augusttrading.desktop', 'August Trading', 'august-trading', 'August Trading Harness', 'August 3.5'];

const userDataRoots = () => {
    const home = os.homedir();
    if (process.platform === 'win32') return [process.env.APPDATA || path.join(home, 'AppData', 'Roaming')];
    if (process.platform === 'darwin') return [path.join(home, 'Library', 'Application Support')];
    return [process.env.XDG_CONFIG_HOME || path.join(home, '.config')];
};

const readJson = (file) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};

/** @returns {{ url: string, token: string, source: string } | { error: string }} */
function findBridge() {
    if (process.env.AUGUST_BRIDGE_URL && process.env.AUGUST_BRIDGE_TOKEN) {
        return { url: process.env.AUGUST_BRIDGE_URL, token: process.env.AUGUST_BRIDGE_TOKEN, source: 'environment' };
    }
    const candidates = process.env.AUGUST_BRIDGE_CONFIG
        ? [process.env.AUGUST_BRIDGE_CONFIG]
        : [path.join(__dirname, '..', 'agent-bridge.json'), ...userDataRoots().flatMap(root => APP_DIRS.map(d => path.join(root, d, 'agent-bridge.json')))];
    const found = candidates
        .map(file => ({ file, cfg: readJson(file), mtime: (() => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } })() }))
        .filter(c => c.cfg);
    const live = found.filter(c => c.cfg.enabled && c.cfg.url && c.cfg.token).sort((a, b) => b.mtime - a.mtime);
    if (live.length) return { url: live[0].cfg.url, token: live[0].cfg.token, source: live[0].file };
    if (found.length) return { error: `Agent access is off (or August is closed). Turn it on in August: Settings → Data → Agent access. Config: ${found[0].file}` };
    return { error: `August's agent bridge was not found. Open August (desktop) and turn on Settings → Data → Agent access. Looked in: ${candidates.join(', ')}` };
}

/**
 * Call one bridge method. Resolves to the method's result; rejects with the
 * bridge's own error text (a refusal names its reason).
 */
async function callBridge(method, params = {}, { agent = 'external agent', timeoutMs = 210_000 } = {}) {
    const bridge = findBridge();
    if ('error' in bridge) throw new Error(bridge.error);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
        res = await fetch(bridge.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridge.token}`, 'X-August-Agent': agent },
            body: JSON.stringify({ method, params }),
            signal: ctrl.signal,
        });
    } catch (e) {
        throw new Error(`could not reach August at ${bridge.url} — is the app open with Agent access on? (${e && e.message ? e.message : e})`, { cause: e });
    } finally {
        clearTimeout(timer);
    }
    let body = null;
    try { body = await res.json(); } catch { /* fall through */ }
    if (!body || body.ok !== true) throw new Error((body && body.error) || `August answered HTTP ${res.status}`);
    return body.result;
}

module.exports = { findBridge, callBridge };
