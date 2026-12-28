'use strict';
/** What the checks in this folder share: `ok`, reading source files, and loading a module of the app into node. */

const fs = require('fs');
const path = require('path');
const { installStorage } = require('../ablation.cjs');
const { walk, resolveSpecifier } = require('../repo-scan.cjs');

const ROOT = path.resolve(__dirname, '../..');
/** Inside node_modules, so that a bundle finds the installed packages. */
const CACHE_DIR = path.join(ROOT, 'node_modules', '.cache', 'august-contracts');

// ── results ──

const results = { passed: 0, failures: [] };

/** Records one check. A failure does not stop the rest. */
const ok = (name, condition, detail = '') => {
    if (condition) results.passed++;
    else results.failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};

const fmt = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

/** A candle for the market checks. Without `takerBuy` the volume that was bought is unknown. */
const candle = (time, open, high, low, close, volume, takerBuy) => ({
    time, open, high, low, close, volume,
    ...(takerBuy === undefined ? {} : { takerBuyVolume: takerBuy }),
});

/** An empty browser: storage, events that go nowhere, and a window. The runner takes it away after each check. */
const installBrowser = (user) => {
    installStorage(user ? { last_active_user: user } : {});
    globalThis.Event = class Event { constructor(type) { this.type = type; } };
    globalThis.CustomEvent = class CustomEvent extends globalThis.Event {
        constructor(type, options) { super(type); this.detail = options?.detail; }
    };
    globalThis.window = globalThis;
    globalThis.dispatchEvent = () => true;
    globalThis.addEventListener = () => {};
    globalThis.removeEventListener = () => {};
};

// ── source files ──

const sourceTexts = new Map();
const readSource = (rel) => {
    if (!sourceTexts.has(rel)) sourceTexts.set(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    return sourceTexts.get(rel);
};

/** A file and the folder it was split into, as one text, so that moving code between them hides nothing. */
const readWithFolder = (file, folder) => [
    readSource(file),
    ...walk(path.join(ROOT, folder), { accept: (name) => name.endsWith('.ts') }).map((f) => fs.readFileSync(f, 'utf8')),
].join('\n');
const readTaLibrary = () => readWithFolder('src/services/analysis/taLibrary.ts', 'src/services/analysis/indicators');
const readTechnicalReads = () => readWithFolder('src/services/analysis/TechnicalAnalysisService.ts', 'src/services/analysis/technical');
const readDeskSources = () => readWithFolder('src/services/analysis/DeskToolsService.ts', 'src/services/analysis/deskTools');
/** One file of the desk tools, for words that the other files have too. */
const readDeskModule = (rel) => readSource(`src/services/analysis/deskTools/${rel}`);
const readChatSurface = () => ['chatSurfaceTurn.ts', 'chatSurface/grounding.ts', 'chatSurface/surfaceTools.ts',
    'chatSurface/surfacePrompt.ts', 'chatSurface/surfacePanelTools.ts']
    .map((file) => readSource(`src/services/trade/${file}`)).join('\n');

// ── modules of the app ──

const BUNDLE_OPTIONS = {
    bundle: true,
    // Node loads each package once, instead of a copy in every bundle.
    packages: 'external',
    platform: 'node',
    format: 'cjs',
    write: false,
};

const entrySource = (from, rel, expose) => [
    `export * from '${from}/${rel}';`,
    ...Object.entries(expose).map(([name, file]) => `export * as ${name} from '${from}/${file}';`),
].join('\n');
const bundleKey = (rel, expose) => `${rel}::${Object.entries(expose).sort().map(([k, v]) => `${k}=${v}`).join(',')}`;

/** The built text of each bundle. Never the loaded module: each check needs its own, with its own storage. */
const bundleTexts = new Map();

/** The bundles that the checks name in their source. A name in a variable is not found, and is built when it is needed. */
const namedBundles = () => {
    const found = new Map();
    for (const file of walk(__dirname, { accept: (name) => name.endsWith('.cjs') })) {
        const calls = fs.readFileSync(file, 'utf8').matchAll(/\bloadModule\(\s*'([^']+)'\s*(?:,\s*\{([^}]*)\}\s*)?\)/g);
        for (const [, rel, body = ''] of calls) {
            const listed = Object.fromEntries([...body.matchAll(/(\w+):\s*'([^']+)'/g)].map(([, k, v]) => [k, v]));
            const expose = { ...(body.includes('...NOTEBOOK') ? NOTEBOOK : {}), ...listed };
            found.set(bundleKey(rel, expose), { rel, expose });
        }
    }
    return found;
};

/** Builds all named bundles in one run, which reads each source file once. One run for each takes twice as long. */
const buildNamedBundles = (esbuild) => {
    const bundles = [...namedBundles()];
    const dir = fs.mkdtempSync(path.join(CACHE_DIR, 'entries-'));
    try {
        const from = ROOT.replace(/\\/g, '/');
        const entryPoints = bundles.map(([, { rel, expose }], i) => {
            const file = path.join(dir, `e${i}.ts`);
            fs.writeFileSync(file, entrySource(from, rel, expose));
            return file;
        });
        const built = esbuild.buildSync({ ...BUNDLE_OPTIONS, entryPoints, outdir: dir, absWorkingDir: ROOT, logLevel: 'silent' });
        for (const file of built.outputFiles) {
            const at = /^e(\d+)\.js$/.exec(path.basename(file.path));
            if (at) bundleTexts.set(bundles[Number(at[1])][0], file.text);
        }
    } catch {
        // Each check then builds its own bundle and shows its own error.
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
};

/** Removes what a run that crashed left behind. Files younger than an hour may belong to a run that is still going. */
const removeOldBundles = () => {
    try {
        const cutoff = Date.now() - 60 * 60_000;
        for (const name of fs.readdirSync(CACHE_DIR)) {
            const file = path.join(CACHE_DIR, name);
            if (/^contracts-.*\.cjs$/.test(name) && fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
        }
    } catch { /* Only cleaning up. */ }
};

/** esbuild's JS API, because its command file is a program on Linux and a script on Windows. */
let esbuild = null;
const startBundling = () => {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    removeOldBundles();
    esbuild = require('esbuild');
    buildNamedBundles(esbuild);
};

const bundleText = (rel, expose) => {
    const key = bundleKey(rel, expose);
    if (!bundleTexts.has(key)) {
        const { outputFiles } = esbuild.buildSync({
            ...BUNDLE_OPTIONS,
            stdin: { contents: entrySource('.', rel, expose), resolveDir: ROOT, sourcefile: 'contract-entry.ts', loader: 'ts' },
            logLevel: 'error',
        });
        bundleTexts.set(key, outputFiles[0].text);
    }
    return bundleTexts.get(key);
};

/**
 * Loads a TypeScript module, fresh each time, so that it sees the storage the check has put in place. `expose` adds more
 * modules to the same bundle, by name: use it when they must share what they keep in memory.
 */
const loadModule = (rel, expose = {}) => {
    if (!esbuild) startBundling();
    // The real path: node remembers a module by it, also when node_modules is a link.
    const name = [rel.replace(/[^a-z0-9]+/gi, '-'), ...Object.keys(expose).sort()].join('-');
    const file = path.join(fs.realpathSync(CACHE_DIR), `contracts-${name}-${process.pid}.cjs`);
    fs.writeFileSync(file, bundleText(rel, expose));
    try {
        return require(file);
    } finally {
        delete require.cache[file];
        try { fs.unlinkSync(file); } catch { /* Only cleaning up. */ }
    }
};

// ── modules that are used together ──

const filesOf = (folder, names) => Object.fromEntries(names.map(name => [name, `src/services/learning/${folder}/${name}.ts`]));
/** Puts the exports of these parts of a bundle in one object. */
const joined = (bundle, parts) => Object.assign({}, ...Object.keys(parts).map(name => bundle[name]));

const SKILLS = filesOf('skills', ['skillMarkdown', 'skillFiles', 'skillIndex', 'skillDuplicates', 'writeSkill', 'importSkill', 'migrateSkills']);
const skillsOf = bundle => joined(bundle, SKILLS);
const loadSkills = () => Object.assign({}, ...Object.values(SKILLS).map(file => loadModule(file)));

const FACTS = filesOf('facts', ['factStore', 'readFacts', 'writeFacts', 'searchFacts', 'factIndex', 'migrateFacts']);
const factsOf = bundle => joined(bundle, FACTS);
const loadFacts = () => factsOf(loadModule('src/services/learning/facts/fact.ts', FACTS));

const TRADE_RULES = filesOf('tradeRules', ['hindsight', 'promotionChecks', 'candidateLessons', 'activeRules', 'ruleProposals', 'reviewTrade']);
const loadTradeRules = () => joined(loadModule('src/services/learning/tradeRules/quadrant.ts', TRADE_RULES), TRADE_RULES);

const NOTEBOOK = filesOf('notebook', ['loadNotebook', 'notebookState', 'modelNotes', 'tradeDiary', 'tradeLessons']);
const notebookOf = bundle => joined(bundle, NOTEBOOK);

module.exports = {
    ROOT, results, ok, fmt, candle, installStorage, installBrowser, walk, resolveSpecifier,
    readSource, readWithFolder, readTaLibrary, readTechnicalReads, readDeskSources, readDeskModule, readChatSurface,
    loadModule, SKILLS, skillsOf, loadSkills, FACTS, factsOf, loadFacts, loadTradeRules, NOTEBOOK, notebookOf,
};
