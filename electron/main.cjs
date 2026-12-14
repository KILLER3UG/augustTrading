const { app, BrowserWindow, ipcMain, protocol, net, safeStorage, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { autoUpdater } = require('electron-updater');
const { spawn } = require('child_process');
const { resolveRepoPath } = require('../shared/repoSandbox.cjs');
const { resolveExpectedUpdateRepo, evaluateUpdateChannelPolicy } = require('../shared/updateVerificationPolicy.cjs');
const {
    UPDATE_STARTUP_DELAY_MS,
    UPDATE_CHECK_INTERVAL_MS,
    createUpdateInfo,
    shouldRunBackgroundCheck,
    reduceUpdateInfo,
    toPublicUpdateInfo,
} = require('../shared/updaterStateMachine.cjs');
const { createAgentBridge } = require('./agentBridge.cjs');
const { createMcpHost } = require('./mcpHost.cjs');
const pkgPublish = (() => {
    try {
        // electron-builder strips build.publish from the packaged package.json;
        // the shared resolver keeps the owner's pinned identity in that case.
        return resolveExpectedUpdateRepo(require('../package.json')?.build?.publish);
    } catch {
        return resolveExpectedUpdateRepo(null);
    }
})();

// ── REPO BRIDGE (dev only) ──────────────────────────────────────────────────
// The model may read and edit THIS checkout when the app runs from source and
// the owner names it with AUGUSTTRADING_REPO. A packaged build has no dev
// server to apply edits, so it reports the tool as unavailable rather than
// pretending. Every path goes through shared/repoSandbox.cjs; every write
// leaves a copy under .august-checkpoints and names its path in the receipt,
// so a human can put the bytes back by hand. The app writes those copies and
// has no restore path — it does not promise an undo it has not built.
const AUGUSTTRADING_REPO = process.env.AUGUSTTRADING_REPO
    ? path.resolve(process.env.AUGUSTTRADING_REPO)
    : null;
const AUGUSTTRADING_CLONE_URL = process.env.AUGUSTTRADING_CLONE_URL
    ? String(process.env.AUGUSTTRADING_CLONE_URL).trim()
    : '';
// The active checkout: the owner's env path in dev, or the self-hosted clone
// the app installs for itself on first use (userData/harness-src). Mutable
// because setupSession() switches it at runtime and the window reloads onto
// the build that checkout produces.
let activeRepoRoot = AUGUSTTRADING_REPO;
const repoReady = () => Boolean(activeRepoRoot);
const REPO_READ_CAP = 200 * 1024;
const REPO_LIST_CAP = 200;
const bundledDist = path.resolve(__dirname, '../dist');
/** The build the window serves: the checkout's dist when it has one, else the
 *  installer's own. Resolved per request so a completed setup/apply needs only
 *  a reload, not a re-registration of the app:// protocol. */
const persistedRoot = () => {
    try {
        const p = path.join(app.getPath('userData'), 'harness-src');
        return fs.existsSync(path.join(p, 'package.json')) ? p : null;
    } catch { return null; }
};
const currentRepoRoot = () => activeRepoRoot || persistedRoot();
const repoDist = () => {
    const root = currentRepoRoot();
    if (!root) return bundledDist;
    const dist = path.join(root, 'dist');
    return fs.existsSync(path.join(dist, 'index.html')) ? dist : bundledDist;
};

/** Run one command in the checkout, resolving with the tail of its output. */
const runInRepo = (cmd, args, timeoutMs = 300_000, cwd = activeRepoRoot) => new Promise((resolve) => {
    const child = spawn(cmd, args, {
        cwd,
        shell: process.platform === 'win32' && /\.cmd$/i.test(cmd),
        windowsHide: true,
    });
    let output = '';
    const take = (chunk) => { output = `${output}${chunk.toString()}`.slice(-8000); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, error: err.message, output }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, output: output.trim() }); });
});
const npmCmd = () => (process.platform === 'win32' ? 'npm.cmd' : 'npm');

function setupRepoBridge() {
    // A self-hosted checkout installed by a previous session stays active.
    if (!activeRepoRoot) activeRepoRoot = persistedRoot();
    const refused = { ok: false, error: 'Refused — the request did not come from the app window.' };
    const unavailable = { ok: false, error: 'no checkout is active: in dev set AUGUSTTRADING_REPO; in the installed app run repo_setup once (owner sets AUGUSTTRADING_CLONE_URL)' };

    trustedHandle('repo:info', () => {
        if (!activeRepoRoot) {
            return {
                ok: true, available: false, mode: 'bundled',
                reason: app.isPackaged
                    ? 'no self-hosted checkout yet — run repo_setup once (AUGUSTTRADING_CLONE_URL must be set)'
                    : 'AUGUSTTRADING_REPO is not set',
                cloneUrlConfigured: Boolean(AUGUSTTRADING_CLONE_URL),
            };
        }
        return {
            ok: true, available: true, root: activeRepoRoot,
            mode: app.isPackaged ? 'self-hosted' : 'dev',
            serving: repoDist() === bundledDist ? 'bundled' : 'checkout',
        };
    }, refused);

    trustedHandle('repo:list', (_event, rel) => {
        if (!repoReady()) return unavailable;
        const atRoot = rel == null || rel === '' || rel === '.' || rel === '/';
        const r = atRoot ? { ok: true, abs: activeRepoRoot, rel: '' } : resolveRepoPath(activeRepoRoot, rel);
        if (!r.ok) return r;
        try {
            const entries = fs.readdirSync(r.abs, { withFileTypes: true })
                .filter(e => !e.name.startsWith('.env'))
                .slice(0, REPO_LIST_CAP)
                .map(e => ({ path: `${r.rel ? `${r.rel}/` : ''}${e.name}`, dir: e.isDirectory() }));
            return { ok: true, path: r.rel, entries };
        } catch (err) {
            return { ok: false, error: `list failed: ${err.message}` };
        }
    }, refused);

    trustedHandle('repo:read', (_event, rel) => {
        if (!repoReady()) return unavailable;
        const r = resolveRepoPath(activeRepoRoot, rel);
        if (!r.ok) return r;
        try {
            if (fs.statSync(r.abs).size > REPO_READ_CAP) return { ok: false, error: 'file is larger than 200 KB' };
            return { ok: true, path: r.rel, content: fs.readFileSync(r.abs, 'utf8') };
        } catch (err) {
            return { ok: false, error: `read failed: ${err.message}` };
        }
    }, refused);

    trustedHandle('repo:write', (_event, rel, content) => {
        if (!repoReady()) return unavailable;
        const r = resolveRepoPath(activeRepoRoot, rel);
        if (!r.ok) return r;
        const text = typeof content === 'string' ? content : '';
        if (Buffer.byteLength(text, 'utf8') > REPO_READ_CAP) return { ok: false, error: 'content is larger than 200 KB' };
        try {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            const checkpoint = path.join(activeRepoRoot, '.august-checkpoints', stamp, r.rel);
            fs.mkdirSync(path.dirname(checkpoint), { recursive: true });
            if (fs.existsSync(r.abs)) fs.copyFileSync(r.abs, checkpoint);
            fs.mkdirSync(path.dirname(r.abs), { recursive: true });
            const tmp = `${r.abs}.august-tmp`;
            fs.writeFileSync(tmp, text, 'utf8');
            fs.renameSync(tmp, r.abs);
            return { ok: true, path: r.rel, checkpoint: path.relative(activeRepoRoot, checkpoint).replace(/\\/g, '/') };
        } catch (err) {
            return { ok: false, error: `write failed: ${err.message}` };
        }
    }, refused);

    // Dev: the Vite server already applied the save, so apply is the typecheck
    // gate. Installed self-host: the window serves the checkout's dist, so
    // apply must BUILD, then reload onto the bytes it just produced. A failed
    // build changes nothing — the previous dist keeps serving.
    trustedHandle('repo:apply', async () => {
        if (!repoReady()) return unavailable;
        const script = app.isPackaged ? 'build' : 'typecheck';
        // `--ignore-scripts` runs the named script and SKIPS npm's pre/post
        // hooks around it. A hook is a shell command in the build process on
        // the machine, so running one is a different privilege level from
        // "the model may edit the source" - and the manifest that holds the
        // hooks is not editable either (shared/repoSandbox.cjs). This is the
        // belt to that braces: a checkout that already carried a hook runs
        // the script without it.
        const res = await runInRepo(npmCmd(), ['run', '--ignore-scripts', script], 300_000);
        if (!res.ok) return res;
        if (app.isPackaged && mainWindow) {
            try { mainWindow.reload(); } catch { /* window may be gone */ }
        }
        return { ...res, script, applied: app.isPackaged ? 'built and reloaded' : 'typechecked; the dev server already applied the save' };
    }, refused);

    // First-run self-host (the Hermes shape): clone the OWNER-CONFIGURED repo
    // into userData, install, build, and switch the window onto that build.
    // No model-supplied URL: the tool takes no arguments, so a seat cannot
    // point the installer at an arbitrary repository.
    const setupSelfHosted = async () => {
        if (!app.isPackaged) {
            return { ok: false, error: 'repo_setup is for the installed app; in dev point AUGUSTTRADING_REPO at your checkout' };
        }
        if (!AUGUSTTRADING_CLONE_URL) {
            return { ok: false, error: 'AUGUSTTRADING_CLONE_URL is not set on this machine — the owner must name the repository to clone' };
        }
        const target = path.join(app.getPath('userData'), 'harness-src');
        if (!fs.existsSync(path.join(target, 'package.json'))) {
            // The clone runs from the PARENT: its target does not exist yet, and
            // spawn with a missing cwd fails before git is ever reached.
            activeRepoRoot = target;
            const clone = await runInRepo(
                'git', ['clone', '--depth', '1', AUGUSTTRADING_CLONE_URL, target],
                600_000, app.getPath('userData'),
            );
            if (!clone.ok) { activeRepoRoot = null; return { ...clone, step: 'clone' }; }
        }
        activeRepoRoot = target;
        const install = await runInRepo(npmCmd(), ['install', '--no-audit', '--no-fund'], 900_000);
        if (!install.ok) return { ...install, step: 'install', root: target };
        const build = await runInRepo(npmCmd(), ['run', 'build'], 600_000);
        if (!build.ok) return { ...build, step: 'build', root: target };
        if (mainWindow) { try { mainWindow.reload(); } catch { /* window may be gone */ } }
        return {
            ok: true, root: target, step: 'done',
            note: 'Self-hosted checkout installed and built; the window now serves that build. The repo tools edit this checkout, not the installer bundle.',
        };
    };
    // One setup at a time: the boot auto-start and a model call must never run
    // two installs into the same target.
    let setupRunning = false;
    const runSetupOnce = async () => {
        if (setupRunning) return { ok: false, error: 'self-host setup is already running' };
        setupRunning = true;
        try { return await setupSelfHosted(); } finally { setupRunning = false; }
    };
    trustedHandle('repo:setup', () => runSetupOnce(), refused);

    // Installed app + owner-configured clone URL + no checkout yet: install
    // the self-hosted build in the background. The bundled app keeps running
    // until the build lands, then the window reloads onto it.
    if (app.isPackaged && !activeRepoRoot && AUGUSTTRADING_CLONE_URL) {
        setTimeout(() => {
            void runSetupOnce().then((r) => {
                if (!r.ok) console.error(`[selfhost] setup failed at ${r.step || 'start'}: ${r.error || r.output || 'unknown error'}`);
            });
        }, 4000);
    }
}
// Shared provider wire-request policy — the SAME module the renderer and the
// vite dev proxy use (thinking gate + effort-scaled budget + messages
// temperature, Gemini thinking params, HTTPS/private-LAN URL host rules).
// Desktop used to carry drifted inline copies (stale Claude regex missing
// sonnet-5/opus-5, fixed 0.35 budget, localhost-only HTTP rule); they are all
// deleted and every decision now comes from this require.
const policy = require('../shared/providerRequestPolicy.cjs');

const isDev = !app.isPackaged;
const isInstallerSmoke = process.env.AUGUST_SMOKE_TEST === '1';

if (isInstallerSmoke) {
    // The smoke probe must exercise the packaged renderer without contacting
    // providers, market-data APIs, or the update service.
    app.commandLine.appendSwitch('disable-background-networking');
    app.commandLine.appendSwitch('disable-component-update');
    app.commandLine.appendSwitch('metrics-recording-only');
}

function blockSmokeNetwork() {
    if (!isInstallerSmoke) return;
    // Defense in depth: the probe also sets the renderer offline and aborts
    // external routes, while this main-session guard catches Electron/net.fetch
    // traffic (including accidental provider or updater calls).
    session.defaultSession.webRequest.onBeforeRequest(
        { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
        (_details, callback) => callback({ cancel: true })
    );
}

// =============================================================================
// USERDATA PATH PRESERVATION (rename chain: "August 3.5" → "August Trading" →
// "August Trading Harness" → "August Trading")
// =============================================================================
// Electron derives %APPDATA%/<productName> from package.json's build
// productName. The rename would otherwise strand every existing user's
// data (safeStorage-encrypted provider keys, SQLite/IndexedDB journals,
// preferences) in the old folder. Before anything else touches userData,
// carry the old folder's contents across exactly once, then mark it
// migrated so later boots never re-copy.

// Newest first: if both old folders exist, the newer one's files win and the
// older migration only fills gaps the new install does not already have.
const LEGACY_PRODUCT_NAMES = ['August Trading Harness', 'August Trading', 'August 3.5'];
const MIGRATION_STAMP = '.migrated-to-august-trading';

const preserveLegacyUserData = () => {
    try {
        if (isInstallerSmoke) return; // never migrate or inspect real user data
        // DEV GUARD (crosscheck §5): dev userData is named after the package
        // name, NOT the productName, so the basename check below never fires
        // while running `npm run electron:dev` — a dev boot on a machine with
        // legacy production data used to fs.renameSync the user's real
        // keys/journal INTO the dev folder and stamp it migrated, stranding it
        // from the packaged app. Only the packaged app may migrate.
        if (!app.isPackaged) return;
        const current = app.getPath('userData');
        const currentName = path.basename(current);
        for (const legacyName of LEGACY_PRODUCT_NAMES) {
            if (legacyName === currentName) continue; // still on a legacy name: nothing to carry over
            const legacy = path.join(path.dirname(current), legacyName);
            if (!fs.existsSync(legacy)) continue; // that name never ran on this machine
            const stamp = path.join(legacy, MIGRATION_STAMP);
            if (fs.existsSync(stamp)) continue; // one-time migration already done
            fs.mkdirSync(current, { recursive: true });
            for (const entry of fs.readdirSync(legacy)) {
                const from = path.join(legacy, entry);
                const to = path.join(current, entry);
                if (fs.existsSync(to)) continue; // never clobber files the new install already wrote
                try { fs.renameSync(from, to); } catch {
                    try { fs.cpSync(from, to, { recursive: true }); } catch { /* skip unreadable entry */ }
                }
            }
            fs.writeFileSync(stamp, new Date().toISOString());
        }
    } catch { /* never let data migration break boot */ }
};

preserveLegacyUserData();

// =============================================================================
// WINDOW-STATE PERSISTENCE
// =============================================================================

// Restore the window size/position across restarts. Bounds are saved to a
// small JSON file in userData on close and validated on load (a position on a
// disconnected monitor is discarded so the window never opens off-screen).
const windowStateFile = () => path.join(app.getPath('userData'), 'window-state.json');

const DEFAULT_BOUNDS = { width: 1200, height: 800 };

function loadWindowState() {
    try {
        const raw = fs.readFileSync(windowStateFile(), 'utf-8');
        const state = JSON.parse(raw);
        const bounds = {
            width: typeof state.width === 'number' && state.width >= 800 ? state.width : DEFAULT_BOUNDS.width,
            height: typeof state.height === 'number' && state.height >= 600 ? state.height : DEFAULT_BOUNDS.height,
            x: typeof state.x === 'number' ? state.x : undefined,
            y: typeof state.y === 'number' ? state.y : undefined,
        };
        // If a saved position doesn't intersect any display, drop it.
        if (state.x !== undefined && state.y !== undefined) {
            const visible = require('electron').screen.getAllDisplays().some(d => {
                const a = d.workArea;
                return state.x >= a.x - bounds.width + 80 && state.x <= a.x + a.width - 80
                    && state.y >= a.y - 20 && state.y <= a.y + a.height - 60;
            });
            if (!visible) {
                delete bounds.x;
                delete bounds.y;
            }
        }
        bounds.maximized = state.maximized === true;
        return bounds;
    } catch {
        return { ...DEFAULT_BOUNDS };
    }
}

function saveWindowState(win) {
    try {
        if (win.isDestroyed()) return;
        const bounds = win.getNormalBounds();
        fs.writeFileSync(windowStateFile(), JSON.stringify({ ...bounds, maximized: win.isMaximized() }));
    } catch {
        // best-effort — window-state persistence must never break shutdown
    }
}

// =============================================================================
// CUSTOM PROTOCOL (app://) — must be registered before app.ready
// =============================================================================
// Using a custom protocol instead of file:// gives the renderer a proper origin,
// which fixes CORS failures on <script type="module" crossorigin> tags that Vite
// emits in the production build. On file:// the origin is opaque ("null") and
// module script fetches fail silently, causing a white screen.
protocol.registerSchemesAsPrivileged([
    {
        scheme: 'app',
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            corsEnabled: true,
            stream: true,
        },
    },
]);

let mainWindow = null;

// =============================================================================
// IPC SENDER-FRAME TRUST — the ONE guard every privileged channel goes through
// =============================================================================
// The preload bridge (electron/preload.cjs) is exposed to WHATEVER document is
// loaded in the window, so "which frame asked" is the only thing that tells
// the app apart from something that merely looks like it. A remote iframe, a
// second window, or a devtools view all reach the same bridge.
//
// The trusted frame is the main window's MAIN frame and nothing else. The
// comparison is by frame OBJECT identity, not by origin — a same-origin
// iframe is a different frame object, so it is refused too.
//
// A refused call returns the SAME shape the handler returns on its own
// failure path, so the renderer's handling is identical for a trusted and an
// untrusted sender. The trusted path is untouched: the handler body is called
// exactly as before, with the same arguments.
const isTrustedSenderFrame = (event) => {
    if (!event || !mainWindow || mainWindow.isDestroyed()) return false;
    const frame = event.senderFrame;
    if (!frame) return false;
    const contents = mainWindow.webContents;
    if (!contents || !contents.mainFrame) return false;
    return frame === contents.mainFrame;
};

/**
 * Register an IPC handler behind the sender-frame guard.
 * `refuse` is what a refused call returns; every channel passes the value its
 * own handler already returns on failure (null for the crypto calls, false
 * for the boolean ones, {ok:false} for the provider ones), so the refusal is
 * indistinguishable from the handler's own error path to the renderer.
 */
const trustedHandle = (channel, handler, refuse) => {
    ipcMain.handle(channel, (event, ...args) => {
        if (!isTrustedSenderFrame(event)) {
            console.warn(`[main] refused IPC "${channel}" — the sender frame is not the app window`);
            return typeof refuse === 'function' ? refuse() : refuse;
        }
        return handler(event, ...args);
    });
};

// =============================================================================
// DESKTOP STORE — the file backend for stores that outgrew a browser budget
// =============================================================================

/**
 * On desktop every big store was renderer `localStorage`: Preferences only takes
 * its native branch on Capacitor, and Electron is not that. So chats, the
 * notebook, payloads, drafts and amendments shared one ~5 MiB origin budget while
 * the product ruling is "store everything, no cap". These three channels are the
 * destination: plain JSON files under `<userData>/store`, written atomically by
 * electron/storeFs.cjs (which owns the key/path safety, the backup and the size
 * ceiling — this file only transports).
 *
 * Every call returns `{ok, value?|error}` and NOTHING throws across the bridge: a
 * failed write must reach the renderer as a failure it can report, never as a
 * rejected promise a caller forgets to catch.
 */
const { createStore } = require('./storeFs.cjs');
let desktopStore = null;
const getDesktopStore = () => (desktopStore ??= createStore(path.join(app.getPath('userData'), 'store')));
const untrusted = { ok: false, error: 'untrusted sender' };
trustedHandle('store:read', (_event, key) => getDesktopStore().read(key), untrusted);
trustedHandle('store:write', (_event, key, value) => getDesktopStore().write(key, value), untrusted);
trustedHandle('store:remove', (_event, key) => getDesktopStore().remove(key), untrusted);
trustedHandle('store:location', () => getDesktopStore().location(), null);
trustedHandle('store:list', (_event, prefix) => getDesktopStore().list(prefix), untrusted);

const {
    activeProviderRequests,
    fetchUpstream,
    sendDiscoverRequest,
    sendProviderRequest,
} = require('./providerTransport.cjs');

// =============================================================================
// APP PROTOCOL HANDLER — registered EXACTLY ONCE at whenReady
// =============================================================================
// protocol.handle used to sit inside createWindow(); with the macOS
// activate-recreate path that re-registers the scheme on every window
// rebuild (replacing the prior handler — benign, but structural sloppiness
// the audit flagged). One idempotent registration at boot instead.
let appProtocolRegistered = false;
function registerAppProtocol() {
    if (appProtocolRegistered || isDev) return;
    appProtocolRegistered = true;
    protocol.handle('app', (request) => {
        // Per-request root: after a self-host setup or a successful packaged
        // build, a reload serves the checkout's dist without re-registering.
        const distPath = repoDist();
        const url = new URL(request.url);
        if (url.protocol !== 'app:' || url.hostname !== '.') {
            return new Response('Not found', { status: 404 });
        }

        let filePath;
        try {
            filePath = decodeURIComponent(url.pathname);
        } catch {
            return new Response('Bad request', { status: 400 });
        }

        if (filePath === '/' || filePath === '') {
            filePath = '/index.html';
        }

        const fullPath = path.resolve(distPath, `.${filePath}`);
        const relativePath = path.relative(distPath, fullPath);
        if (
            relativePath === '..' ||
            relativePath.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relativePath)
        ) {
            return new Response('Forbidden', { status: 403 });
        }

        return net.fetch(pathToFileURL(fullPath).toString());
    });
}

async function createWindow() {
    const saved = loadWindowState();
    mainWindow = new BrowserWindow({
        width: saved.width,
        height: saved.height,
        // Floor the live size at the same bounds loadWindowState clamps to:
        // below ~600px the trade layout degrades into the reported "toggle
        // broke the UI" state — the chart pane hits its min-h floor, the dock
        // transcript collapses to a sliver, and the Key Levels card clips to
        // one row. The window must not be draggable into that state.
        minWidth: 800,
        minHeight: 600,
        ...(saved.x !== undefined && saved.y !== undefined ? { x: saved.x, y: saved.y } : {}),
        // Don't show the frame until the first paint is ready — otherwise a
        // blank/white window flashes on launch (the audit flagged this).
        // `show: false` alone does not fix it: the window's own background is
        // Electron's default white, so anything that paints behind the
        // renderer — the 4s fail-safe show, a failed load — still shows white.
        // This is the page color from index.css (`--color-zinc-950`).
        backgroundColor: '#0a0a0b',
        ...(process.platform === 'win32' || process.platform === 'linux'
            ? {
                titleBarStyle: 'hidden',
                titleBarOverlay: {
                    color: '#0a0a0b',
                    symbolColor: '#a1a1aa',
                    height: 36,
                },
            }
            : process.platform === 'darwin'
                ? { titleBarStyle: 'hiddenInset' }
                : {}),
        show: false,
        // Keep renderer timers/rAF at full rate when the window is hidden or
        // occluded. Electron throttles backgrounded renderers to ~1 timer/min
        // after ~5 min, which on desktop froze the price strip (reconnect
        // setTimeout + REST polls) and suspended the chart repaint until the
        // window refocused — the "prices aren't realtime, then jump" symptom.
        // This is a trading terminal; it must keep ticking in the background.
        backgroundThrottling: false,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            webSecurity: true,
            // Renderer is fully sandboxed — the preload bridge is its only
            // privileged surface (sandboxed preloads support contextBridge/ipc).
            sandbox: true,
            preload: path.join(__dirname, 'preload.cjs')
        },
        icon: path.join(__dirname, '../public/favicon.ico')
    });

    // Show on first paint; a 4s fail-safe covers the custom app:// protocol in
    // case ready-to-show never fires (slow disk, renderer error page).
    let windowShown = false;
    const showWindow = () => {
        if (windowShown || !mainWindow || mainWindow.isDestroyed()) return;
        windowShown = true;
        mainWindow.show();
    };
    mainWindow.once('ready-to-show', showWindow);
    setTimeout(showWindow, 4000);

    // Persist bounds/position on close so the next launch restores them.
    mainWindow.on('close', () => saveWindowState(mainWindow));
    if (saved.maximized) mainWindow.maximize();

    // Remove menu bar for cleaner look
    mainWindow.setMenuBarVisibility(false);

    if ((process.platform === 'win32' || process.platform === 'linux') && typeof mainWindow.setTitleBarOverlay === 'function') {
        mainWindow.webContents.on('zoom-changed', () => {
            try {
                const factor = mainWindow.webContents.getZoomFactor();
                mainWindow.setTitleBarOverlay({
                    color: '#0a0a0b',
                    symbolColor: '#a1a1aa',
                    height: Math.max(28, Math.min(64, Math.round(36 * factor))),
                });
            } catch { /* overlay update best-effort */ }
        });
    }

    if (isDev) {
        // Chromium can retain localhost responses between Electron launches,
        // even when the renderer performs a hard refresh. Disable that cache
        // for the development window and force the first navigation to use
        // the current Vite output.
        const devSession = mainWindow.webContents.session;
        await devSession.clearCache();
        devSession.webRequest.onHeadersReceived(
            { urls: ['http://localhost:*/*', 'http://127.0.0.1:*/*'] },
            (details, callback) => {
                const responseHeaders = { ...details.responseHeaders };
                for (const key of Object.keys(responseHeaders)) {
                    if (key.toLowerCase() === 'cache-control') delete responseHeaders[key];
                }
                responseHeaders['Cache-Control'] = ['no-store, no-cache, must-revalidate, max-age=0'];
                callback({ responseHeaders });
            }
        );
    }

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https:\/\//i.test(url)) {
            require('electron').shell.openExternal(url);
        }
        return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (event, url) => {
        const allowed = isDev ? url.startsWith('http://localhost:') : url.startsWith('app://');
        if (!allowed) event.preventDefault();
    });

    if (isDev) {
        const port = process.env.PORT || 3000;
        // A moved/renamed source file leaves the renderer's HTTP cache
        // serving the module under its OLD url with bindings that no longer
        // initialize — the user-visible crash was `Cannot read properties of
        // null (reading 'useContext')` on the Knowledge surface, from a stale
        // `components/chat/SessionUsagePanel.tsx` chunk after the file had
        // moved to components/settings/. Dev modules are uncached-by-design,
        // so clearing on every dev boot costs one reload and kills the whole
        // class. Prod clears once per version, below.
        try { await session.defaultSession.clearCache(); } catch { /* best-effort */ }
        await mainWindow.loadURL(`http://localhost:${port}`);
        mainWindow.webContents.openDevTools();
    } else {
        // Same class, packaged: an auto-update swaps dist/ bytes under the
        // same app:// urls; a stale cached chunk from the previous version
        // can outlive the swap. One cache clear per NEW version — stamped
        // into userData so an unchanged version pays nothing.
        try {
            const stampPath = path.join(app.getPath('userData'), 'renderer-cache-stamp');
            const version = app.getVersion();
            let stamped = '';
            try { stamped = fs.readFileSync(stampPath, 'utf8'); } catch { /* first run */ }
            if (stamped !== version) {
                await session.defaultSession.clearCache();
                fs.writeFileSync(stampPath, version);
            }
        } catch { /* best-effort */ }
        // Serve the built dist/ folder via the custom app:// protocol
        // (registered once at whenReady — see registerAppProtocol).
        mainWindow.loadURL('app://./index.html');
    }
}

// =============================================================================
// AUTO-UPDATE LOGIC
// =============================================================================

// All state TRANSITIONS live in shared/updaterStateMachine.cjs (pure, tested
// offline). This file only performs the side effects around them.
let updateInfo = createUpdateInfo();

// Set while an update:install is waiting for the renderer's restart animation
// to finish (the overlay sends update:quit-now, with a timeout fallback).
let pendingInstallerQuit = null;

// True only for the one check the trader started by hand (Settings button):
// a failure there is shown, a background check's failure is silent.
let nextCheckIsManual = false;

function sendUpdateStatus() {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update-status', toPublicUpdateInfo(updateInfo));
    }
}

/** Apply one event to the updater state and tell the renderer if it changed. */
function dispatchUpdate(event) {
    const next = reduceUpdateInfo(updateInfo, event);
    if (next === updateInfo) return;
    updateInfo = next;
    sendUpdateStatus();
}

function setupAutoUpdater() {
    // Returned to the boot path: the startup check must answer to the SAME
    // verifiability gate the IPC handlers do, or an unverifiable channel is
    // only refused when the trader clicks the button — while the boot probe
    // has already fetched from it.
    const updateGateRef = { isVerifiable: async () => false };
    // The download is started by OUR handler below (after the verifiability
    // gate), not by electron-updater's autoDownload, so an unverifiable
    // channel can never pull bytes.
    autoUpdater.autoDownload = false;
    // The update installs only when update:install fires. autoInstallOnAppQuit
    // would run NSIS during quit — and on a Windows session-end (shutdown /
    // logoff) that kills the installer mid-write and corrupts the install.
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.autoRunAppAfterInstall = true;
    // A web installer stub can skip the signature/hash check; never load one.
    autoUpdater.disableWebInstaller = true;

    autoUpdater.on('checking-for-update', () => {
        const manual = nextCheckIsManual;
        nextCheckIsManual = false;
        dispatchUpdate({ type: 'check-start', manual });
    });

    autoUpdater.on('update-available', (info) => {
        dispatchUpdate({
            type: 'available',
            version: info?.version,
            currentVersion: app.getVersion(),
            releaseNotes: info?.releaseNotes,
        });
        // Seamless: a strictly newer, verified release downloads in the
        // background; the trader only ever sees the quiet header pill.
        if (updateInfo.status === 'available' && !isInstallerSmoke) {
            void (async () => {
                if (!(await updateGateRef.isVerifiable())) return;
                try {
                    await autoUpdater.downloadUpdate();
                } catch {
                    // The 'error' event already reduced this into visible state.
                }
            })();
        }
    });

    autoUpdater.on('update-not-available', () => {
        dispatchUpdate({ type: 'not-available' });
    });

    autoUpdater.on('download-progress', (progressObj) => {
        dispatchUpdate({
            type: 'progress',
            percent: progressObj.percent,
            bytesPerSecond: progressObj.bytesPerSecond,
            transferred: progressObj.transferred,
            total: progressObj.total,
        });
    });

    autoUpdater.on('update-downloaded', () => {
        dispatchUpdate({ type: 'downloaded' });
    });

    autoUpdater.on('error', (err) => {
        dispatchUpdate({ type: 'error', message: err ? err.message : 'Unknown update error' });
    });

    // IPC handlers — called from the renderer via the preload bridge.
    // Every one of them goes through `trustedHandle`, which refuses a sender
    // frame that is not the app window's main frame (see the guard above).
    const refused = { error: 'Refused — the request did not come from the app window.' };

    // ── Update channel verification policy ─────────────────────────────────
    //
    // Signed builds (app-update.yml carries `publisherName`) enforce full
    // Windows Authenticode verification via electron-updater. Unsigned personal
    // GitHub releases (win.verifyUpdateCodeSignature: false) are allowed when
    // app-update.yml pins the exact HTTPS owner/repo, relying on HTTPS
    // transport + electron-updater's SHA-512 verification against latest.yml.
    const checkUpdateChannelPolicy = async () => {
        try {
            const cfg = await autoUpdater.configOnDisk.value;
            return evaluateUpdateChannelPolicy(cfg, pkgPublish);
        } catch {
            return evaluateUpdateChannelPolicy(null, pkgPublish);
        }
    };
    const updateChannelIsVerifiable = async () => {
        const verdict = await checkUpdateChannelPolicy();
        return verdict.allowed;
    };
    updateGateRef.isVerifiable = updateChannelIsVerifiable;
    const unverifiableUpdateMessage = async () => {
        const verdict = await checkUpdateChannelPolicy();
        return verdict.reason;
    };

    /** One check, from either source. `manual` decides whether a failure is
     *  shown (the trader asked) or swallowed (a background poll). */
    const runUpdateCheck = async (manual) => {
        nextCheckIsManual = manual === true;
        try {
            await autoUpdater.checkForUpdates();
        } catch (err) {
            // electron-updater emits 'error' too, which the reducer already
            // handled (silent for background, visible for manual). Only fall
            // back to dispatching here if that event never arrived.
            if (updateInfo.status === 'checking') {
                dispatchUpdate({ type: 'error', message: err && err.message });
            }
        } finally {
            nextCheckIsManual = false;
        }
    };
    updateGateRef.runBackgroundCheck = async () => {
        if (isInstallerSmoke || !shouldRunBackgroundCheck(updateInfo)) return;
        if (!(await updateChannelIsVerifiable())) return;
        await runUpdateCheck(false);
    };

    trustedHandle('update:check', async () => {
        if (isInstallerSmoke) return toPublicUpdateInfo(updateInfo); // smoke runs must never contact the update service
        const verdict = await checkUpdateChannelPolicy();
        if (!verdict.allowed) {
            updateInfo = { ...updateInfo, status: 'error', error: verdict.reason, origin: null, resumeStatus: null };
            sendUpdateStatus();
            return toPublicUpdateInfo(updateInfo);
        }
        // A check while a download/restart is in flight would fight it.
        if (shouldRunBackgroundCheck(updateInfo)) await runUpdateCheck(true);
        return toPublicUpdateInfo(updateInfo);
    }, () => ({ ...toPublicUpdateInfo(updateInfo), status: 'error', ...refused }));

    trustedHandle('update:download', async () => {
        if (isInstallerSmoke) return toPublicUpdateInfo(updateInfo); // smoke runs must never download an update
        const verdict = await checkUpdateChannelPolicy();
        if (!verdict.allowed) {
            updateInfo = { ...updateInfo, status: 'error', error: verdict.reason, origin: null, resumeStatus: null };
            sendUpdateStatus();
            return toPublicUpdateInfo(updateInfo);
        }
        try {
            await autoUpdater.downloadUpdate();
        } catch {
            // 'error' event already reduced into visible state.
        }
        return toPublicUpdateInfo(updateInfo);
    }, () => ({ ...toPublicUpdateInfo(updateInfo), status: 'error', ...refused }));

    trustedHandle('update:install', async () => {
        if (isInstallerSmoke) return false; // smoke runs must never launch an installer
        // Only install when an update was actually downloaded — quitAndInstall
        // with nothing downloaded throws synchronously inside setImmediate
        // (uncaught exception in main).
        if (updateInfo.status !== 'downloaded') {
            console.warn('[AutoUpdater] update:install ignored — no downloaded update');
            return false;
        }
        if (!(await updateChannelIsVerifiable())) {
            const message = await unverifiableUpdateMessage();
            console.error('[AutoUpdater] update:install refused —', message);
            updateInfo = { ...updateInfo, status: 'error', error: message, origin: null, resumeStatus: null };
            sendUpdateStatus();
            return false;
        }
        // Push an 'installing' status so the renderer overlay can show a
        // "Restarting…" message before the app quits.
        dispatchUpdate({ type: 'install-start' });
        // The overlay plays the restart animation, then sends
        // update:quit-now. The 5s fallback guarantees the update still
        // installs if the renderer is stuck (or hides the overlay entirely);
        // quitAndInstall fires exactly once either way.
        let fired = false;
        const doQuit = () => {
            if (fired) return;
            fired = true;
            pendingInstallerQuit = null;
            try {
                // Explicit trader action ("Restart to update"), never a
                // quit-time side effect: isSilent=false lets the one-click
                // NSIS installer show its own progress, isForceRunAfter=true
                // relaunches August when it finishes. The main process holds
                // no listening servers or sockets of its own to drain; the
                // window-all-closed backstop is skipped while this is pending.
                autoUpdater.quitAndInstall(false, true);
            } catch (err) {
                console.error('[AutoUpdater] quitAndInstall failed, plain quit:', err);
                app.quit();
            }
        };
        pendingInstallerQuit = doQuit;
        setTimeout(doQuit, 5000);
        return true;
    }, () => false);

    // Renderer's "animation done — quit now" ack for the install above.
    ipcMain.on('update:quit-now', (event) => {
        if (!isTrustedSenderFrame(event)) {
            console.warn('[main] refused IPC "update:quit-now" — the sender frame is not the app window');
            return;
        }
        if (pendingInstallerQuit) pendingInstallerQuit();
    });

    trustedHandle('update:get-status', () => toPublicUpdateInfo(updateInfo), () => toPublicUpdateInfo(updateInfo));

    trustedHandle('app:get-version', () => app.getVersion(), () => '');

    trustedHandle('window:set-titlebar-overlay', (_event, opts) => {
        if (!mainWindow || mainWindow.isDestroyed() || typeof mainWindow.setTitleBarOverlay !== 'function') {
            return false;
        }
        const next = {};
        if (opts && typeof opts.color === 'string' && /^#[0-9a-fA-F]{6,8}$/.test(opts.color.trim())) {
            next.color = opts.color.trim();
        }
        if (opts && typeof opts.symbolColor === 'string' && /^#[0-9a-fA-F]{6,8}$/.test(opts.symbolColor.trim())) {
            next.symbolColor = opts.symbolColor.trim();
        }
        if (opts && typeof opts.height === 'number' && Number.isFinite(opts.height)) {
            next.height = Math.max(28, Math.min(64, Math.round(opts.height)));
        }
        if (Object.keys(next).length === 0) return false;
        try {
            mainWindow.setTitleBarOverlay(next);
            return true;
        } catch {
            return false;
        }
    }, () => false);

    trustedHandle('provider:discover', async (_event, config) => {
        if (isInstallerSmoke) {
            return { ok: false, message: 'Provider discovery is disabled during installer smoke.' };
        }
        try {
            return await sendDiscoverRequest(config || {});
        } catch (error) {
            console.error('[main] provider discover failed:', {
                provider: config?.name || 'Provider',
                format: config?.apiFormat,
                message: error instanceof Error ? error.message : String(error),
            });
            return {
                ok: false,
                message: error instanceof Error ? error.message : 'Model discovery failed.',
            };
        }
    }, () => ({ ok: false, message: 'Refused — the request did not come from the app window.' }));

    trustedHandle('provider:chat', async (event, request) => {
        if (isInstallerSmoke) {
            return { ok: false, message: 'Provider requests are disabled during installer smoke.' };
        }
        try {
            return { ok: true, ...(await sendProviderRequest(request, event.sender)) };
        } catch (error) {
            console.error('[main] provider request failed:', {
                provider: request?.config?.name || 'Provider',
                format: request?.config?.apiFormat,
                message: error instanceof Error ? error.message : String(error),
                code: error?.code,
                status: error?.status,
            });
            return {
                ok: false,
                status: typeof error?.status === 'number' ? error.status : undefined,
                code: typeof error?.code === 'string' ? error.code : undefined,
                message: error instanceof Error ? error.message : 'Provider request failed.',
            };
        }
    }, () => ({ ok: false, message: 'Refused — the request did not come from the app window.' }));

    // =========================================================================
    // LOCAL MODELS — pull a model into a local Ollama server (O-161)
    // =========================================================================
    // August is the client; the local server owns the weights. A pull is a
    // streamed POST {root}/api/pull that main relays as throttled progress
    // over `local-models:progress`. Refused for anything but a local / private
    // address (the same isLocalBaseUrl the keyless rule uses), and for a model
    // name outside Ollama's charset, so this cannot become a general fetcher.
    const activeLocalPulls = new Map();
    trustedHandle('local-models:pull', async (event, req) => {
        if (isInstallerSmoke) return { ok: false, message: 'Disabled during installer smoke.' };
        const baseUrl = String(req?.baseUrl ?? '').trim();
        const model = String(req?.model ?? '').trim();
        const requestId = String(req?.requestId ?? '');
        if (!policy.isLocalBaseUrl(baseUrl)) return { ok: false, message: 'Pull is only allowed from a local model server.' };
        if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(model)) return { ok: false, message: 'That is not a model name Ollama accepts (e.g. qwen2.5:7b).' };
        if (!requestId) return { ok: false, message: 'Missing request id.' };
        const root = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
        const controller = new AbortController();
        activeLocalPulls.set(requestId, controller);
        const sender = event.sender;
        let lastSent = 0;
        let lastStatus = '';
        const send = (p, force = false) => {
            const now = Date.now();
            if (!force && p.status === lastStatus && now - lastSent < 250) return;
            lastSent = now;
            lastStatus = p.status;
            if (!sender.isDestroyed()) sender.send('local-models:progress', { requestId, ...p });
        };
        try {
            const response = await fetchUpstream(`${root}/api/pull`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model, stream: true }),
                signal: controller.signal,
            });
            if (!response.ok || !response.body) {
                const text = await response.text().catch(() => '');
                return { ok: false, status: response.status, message: text.slice(0, 300) || `The server answered HTTP ${response.status}.` };
            }
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buf = '';
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buf += decoder.decode(value, { stream: true });
                let nl;
                while ((nl = buf.indexOf('\n')) >= 0) {
                    const line = buf.slice(0, nl).trim();
                    buf = buf.slice(nl + 1);
                    if (!line) continue;
                    let ev;
                    try { ev = JSON.parse(line); } catch { continue; }
                    if (ev && typeof ev.error === 'string') return { ok: false, message: ev.error.slice(0, 300) };
                    const status = typeof ev?.status === 'string' ? ev.status : '';
                    send({
                        status,
                        total: typeof ev?.total === 'number' ? ev.total : undefined,
                        completed: typeof ev?.completed === 'number' ? ev.completed : undefined,
                    }, status === 'success');
                    if (status === 'success') return { ok: true };
                }
            }
            return { ok: true };
        } catch (error) {
            if (error?.name === 'AbortError') return { ok: false, cancelled: true, message: 'Pull cancelled.' };
            return { ok: false, message: error instanceof Error ? error.message : 'Pull failed.' };
        } finally {
            activeLocalPulls.delete(requestId);
        }
    }, () => ({ ok: false, message: 'Refused — the request did not come from the app window.' }));

    trustedHandle('local-models:cancel', (_event, requestId) => {
        const controller = activeLocalPulls.get(String(requestId ?? ''));
        if (!controller) return false;
        controller.abort();
        activeLocalPulls.delete(String(requestId));
        return true;
    }, () => false);

    trustedHandle('provider:cancel', (_event, requestId) => {
        if (typeof requestId !== 'string') return false;
        const controller = activeProviderRequests.get(requestId);
        if (!controller) return false;
        controller.abort();
        activeProviderRequests.delete(requestId);
        return true;
    }, () => false);

    // =========================================================================
    // SECRET ENCRYPTION — API keys at rest
    // =========================================================================
    // The renderer stores provider API keys; on desktop we encrypt them with
    // the OS keychain (DPAPI on Windows, Keychain on macOS) via safeStorage.
    // Payloads are prefixed "enc:v1:" so the renderer can tell encrypted
    // values from legacy plaintext and fall back gracefully when unavailable.
    trustedHandle('crypto:encrypt', (_event, plaintext) => {
        try {
            if (typeof plaintext !== 'string' || !plaintext || !safeStorage.isEncryptionAvailable()) return null;
            return 'enc:v1:' + safeStorage.encryptString(plaintext).toString('base64');
        } catch (err) {
            console.warn('[main] crypto:encrypt failed:', err);
            return null;
        }
    }, () => null);

    trustedHandle('crypto:decrypt', (_event, payload) => {
        try {
            if (typeof payload !== 'string' || !payload.startsWith('enc:v1:')) return null;
            return safeStorage.decryptString(Buffer.from(payload.slice(7), 'base64'));
        } catch (err) {
            console.warn('[main] crypto:decrypt failed:', err);
            return null;
        }
    }, () => null);
    return updateGateRef;
}

// =============================================================================
// APP LIFECYCLE
// =============================================================================

// Single-instance lock: without it a double launch opens two windows and two
// auto-update checks, and the update-status IPC pushes to whichever window
// happens to respond. The second instance focuses the first window instead.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        // Guard the window ALIVE first: 'second-instance' can land after the
        // window was closed (macOS keeps the app running), and isMinimized()
        // on a destroyed BrowserWindow throws.
        if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        }
    });
}

if (gotSingleInstanceLock) {
app.whenReady().then(() => {
    // Deny EVERY permission request (media, geolocation, clipboard,
    // notifications, …) outright: Electron's default grants them, so a
    // compromised renderer (a TradingView script runs in the app origin)
    // could otherwise ask the OS for camera/mic/clipboard. The trading
    // terminal needs none of them.
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
        callback(false);
    });
    registerAppProtocol();
    blockSmokeNetwork();
    createWindow();
    const updateGate = setupAutoUpdater();
    setupRepoBridge();
    // Agent access: a token-gated loopback endpoint for external agents
    // (electron/agentBridge.cjs). Off until the trader switches it on; never
    // started for the installer smoke.
    if (!isInstallerSmoke) {
        const agentBridge = createAgentBridge({
            userDataDir: app.getPath('userData'),
            getWindow: () => mainWindow,
            ipcMain,
            trustedHandle,
            isTrustedSenderFrame,
            // Packaged: the release build ships the native clients as
            // extraResources. Dev: a local `npm run build:native` output.
            nativeClientDir: app.isPackaged
                ? path.join(process.resourcesPath, 'agentClient')
                : path.join(__dirname, '..', 'target', 'release'),
        });
        void agentBridge.start();
        app.on('before-quit', () => { void agentBridge.stop(); });

        // Outbound MCP: main owns the sockets and child processes. The renderer
        // only sees public status and tool results; headers/env stay here.
        const mcpHost = createMcpHost({
            fetchImpl: net.fetch,
        });
        const mcpRefused = () => ({ ok: false, error: 'Refused — the request did not come from the app window.' });
        trustedHandle('mcp:connect', (_event, config) => mcpHost.connectServer(config), mcpRefused);
        trustedHandle('mcp:disconnect', (_event, id) => mcpHost.disconnectServer(id), mcpRefused);
        trustedHandle('mcp:listTools', (_event, id) => mcpHost.listTools(id), mcpRefused);
        trustedHandle('mcp:callTool', (_event, serverId, toolName, args, timeoutMs) =>
            mcpHost.callTool(serverId, toolName, args, timeoutMs), mcpRefused);
        trustedHandle('mcp:status', () => mcpHost.getStatus(), () => []);
        app.on('before-quit', () => { void mcpHost.disconnectAll(); });
    }

    // Check for updates on startup (production only, non-blocking). The
    // installer-smoke probe sets AUGUST_SMOKE_TEST=1 to skip this entirely:
    // a packaged build without app-update.yml (electron-builder --dir) logs
    // an ENOENT here, and a real installer probe should never talk to GitHub.
    // The SAME verifiability gate the check/download IPC handlers use guards
    // this too: an unsigned channel is not refused only at the button while
    // the boot probe has already asked GitHub for the artifact.
    if (!isDev && !isInstallerSmoke) {
        // Startup check after a short delay so cold boot stays instant, then
        // a quiet re-check every few hours while the app stays open. Both go
        // through the same verifiability gate and the same silent-on-failure
        // background path (offline never surfaces an error or an unhandled
        // rejection); a manual check from Settings is the only visible one.
        setTimeout(() => {
            void updateGate.runBackgroundCheck().catch(() => { /* never surfaces */ });
        }, UPDATE_STARTUP_DELAY_MS);
        setInterval(() => {
            void updateGate.runBackgroundCheck().catch(() => { /* never surfaces */ });
        }, UPDATE_CHECK_INTERVAL_MS).unref();
    }

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});
} // gotSingleInstanceLock

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
        // Bounded force-exit backstop. A graceful quit can linger on live
        // network handles (the update check, a provider SSE stream, market
        // sockets) — measured at 20s+ on Windows, which reads to the trader
        // as an app that will not close and leaves orphan processes behind.
        // Five seconds of grace covers the window-state save and any final
        // main-process flush; after that the process goes down for sure.
        // Skipped while an installer quit is pending: quitAndInstall must
        // get the chance to spawn the NSIS installer first.
        setTimeout(() => {
            if (!pendingInstallerQuit) app.exit(0);
        }, 5000).unref();
    }
});
