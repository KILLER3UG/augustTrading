#!/usr/bin/env node
/**
 * check-docs — the living documentation gate.
 *
 * Five rules, each with a reach control so a broken scanner cannot report a
 * clean tree:
 *
 *  1. LINKS — every relative link in a live doc resolves to a file in this repo.
 *  2. SYMBOLS — every `path` › `symbol` citation names a file that exists and a
 *     symbol that occurs in it. Line numbers are deliberately not part of the
 *     format: they rot on the next edit, and a doc that has to be re-anchored
 *     every time code moves stops being read.
 *  3. GATES — every `npm run <script>` named in AGENTS.md exists in package.json.
 *  4. NO LINE NUMBERS — a live doc must not cite `path.ts:123`. The plan
 *     register is exempt: it is a dated measurement at a pinned HEAD.
 *  5. MODULE PATHS — every backticked module path in a live doc names a file
 *     that exists, whatever the surrounding citation style is. Rule 2's format
 *     is `path` › `symbol`; this catches the pages that name a module and put
 *     the function elsewhere in the sentence.
 *  6. ROUTES — every Alt+N in a live doc is a key in `useAppShortcuts` ›
 *     `SURFACE_KEYS` (and opens the route it is paired with), the README names
 *     every route in `useSurface` › `VALID`, and retired names stay retired.
 *  7. FEATURE MAP — every testid docs/engineering/feature-map.md names exists
 *     in src/ (a `*` suffix: the runtime-built id's prefix exists). The map is
 *     how an agent drives the app; a stale id sends it after nothing.
 *
 * "Live docs" are the reading path: AGENTS, README, CONTRIBUTING, docs/README,
 * and docs/{product,architecture,engineering,plan/README}. The register
 * (docs/plan/open-items.md) is NOT in the list on purpose — its rows quote code
 * at a pinned commit, and a gate that checked those citations would only prove
 * the file still cites itself. The reading path is what must stay true.
 *
 * Run: npm run check:docs
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LIVE = [
    'AGENTS.md',
    'DESIGN.md',
    'README.md',
    'CONTRIBUTING.md',
    'docs/README.md',
    'docs/product',
    'docs/architecture',
    'docs/engineering',
    'docs/plan/README.md',
];

const scriptDirRel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');

function docsUnder(entry) {
    const abs = path.join(ROOT, entry);
    if (!fs.existsSync(abs)) return [];
    if (fs.statSync(abs).isFile()) return [abs];
    const out = [];
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
        const p = path.join(abs, e.name);
        if (e.isDirectory()) out.push(...docsUnder(path.relative(ROOT, p)));
        else if (e.name.endsWith('.md')) out.push(p);
    }
    return out;
}

const DOCS = LIVE.flatMap(docsUnder);
const textCache = new Map();
const textOf = (p) => {
    if (!textCache.has(p)) textCache.set(p, fs.readFileSync(p, 'utf8'));
    return textCache.get(p);
};

// ---- file index for bare filenames -----------------------------------------
const byName = new Map();
(function walk(dir) {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        if (['node_modules', '.git', 'dist', 'target', '.local-archive', 'android', 'ios', 'docs'].includes(e.name)) continue;
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) walk(rel);
        else if (/\.(tsx?|jsx?|cjs|mjs)$/.test(e.name)) {
            const list = byName.get(e.name) || [];
            list.push(rel);
            byName.set(e.name, list);
        }
    }
})('');

const MOVED = new Set(['components', 'services', 'hooks', 'utils', 'constants', 'schemas', 'types', 'lib', 'plugins']);
function resolveSource(tok) {
    tok = tok.replace(/^\.\//, '');
    const cands = [tok];
    const first = tok.split('/')[0];
    if (MOVED.has(first)) cands.push('src/' + tok);
    if (/^(App|index)\.(tsx?|css)$/.test(tok)) cands.push('src/' + tok);
    if (tok.startsWith('src/')) cands.unshift(tok);
    for (const c of cands) {
        const abs = path.join(ROOT, c);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return c;
    }
    const hits = byName.get(tok.split('/').pop()) || [];
    const suffixed = hits.filter((h) => h.endsWith(tok));
    if (suffixed.length === 1) return suffixed[0];
    if (hits.length === 1) return hits[0];
    return null;
}

// ---- rules -----------------------------------------------------------------
const findings = { links: [], symbols: [], paths: [], gates: [], lineNumbers: [] };
const counts = { docs: DOCS.length, links: 0, symbols: 0, paths: 0, gates: 0 };

const LINK_RE = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const SYMBOL_RE = /([A-Za-z0-9_./@-]+\.(?:tsx?|jsx?|cjs|mjs))`?\s*›\s*`?([A-Za-z_$][\w$]*)/g;
const LINE_RE = /([A-Za-z0-9_./@-]+\.(?:tsx?|jsx?|cjs|mjs)):(\d{1,5})(?:-\d{1,5})?/g;
// A backticked module path, in either house style — `src/services/x.ts` or the
// older `services/x.ts`. SYMBOL_RE only sees a path when it is followed by a ›
// and a symbol, so a page that names a module and cites its function the other
// way round escaped the gate entirely: learning-loop.md kept pointing at files
// that had been deleted. This rule is the format-agnostic half.
const PATH_RE = /`((?:src\/)?(?:[a-z][a-z0-9_]*\/)+[A-Za-z0-9_.@-]+\.(?:tsx?|jsx?|cjs|mjs))`/g;

function linkResolves(docAbs, target) {
    const clean = target.split('#')[0];
    if (!clean) return true;
    return fs.existsSync(path.resolve(path.dirname(docAbs), clean));
}

function citationVerdict(fileToken, sym) {
    const file = resolveSource(fileToken);
    if (!file) return { ok: false, file: null, reason: 'no file' };
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const re = new RegExp(`\\b${sym.replace(/[$]/g, '\\$&')}\\b`);
    return { ok: re.test(src), file, reason: re.test(src) ? '' : `no ${sym}` };
}

// One walker, one table. Each rule owns its regex, the counter it feeds, when a
// match is exempt, and how a match becomes a finding (or null for a clean one).
const RULES = [
    {
        findings: 'links',
        count: 'links',
        re: LINK_RE,
        // External targets are neither counted nor resolved.
        exempt: (m) => /^(https?:|mailto:|#)/.test(m[1]),
        check: (docPath, m) => (linkResolves(docPath, m[1]) ? null : `${scriptDirRel(docPath)} → ${m[1]}`),
    },
    {
        findings: 'symbols',
        count: 'symbols',
        re: SYMBOL_RE,
        check: (docPath, m) => {
            const verdict = citationVerdict(m[1], m[2]);
            return verdict.ok ? null : `${scriptDirRel(docPath)}: ${verdict.file || m[1]} — ${verdict.reason}`;
        },
    },
    {
        findings: 'paths',
        count: 'paths',
        re: PATH_RE,
        check: (docPath, m) => (resolveSource(m[1]) ? null : `${scriptDirRel(docPath)}: ${m[1]}`),
    },
    {
        findings: 'lineNumbers',
        re: LINE_RE,
        // The plan register is a dated measurement at a pinned HEAD.
        skip: (docPath) => docPath.includes(`${path.sep}plan${path.sep}`),
        check: (docPath, m) => `${scriptDirRel(docPath)}: ${m[0]}`,
    },
];

function walkRule(docPath, rule) {
    if (rule.skip && rule.skip(docPath)) return;
    const text = textOf(docPath);
    let m;
    rule.re.lastIndex = 0;
    while ((m = rule.re.exec(text))) {
        if (rule.exempt && rule.exempt(m)) continue;
        if (rule.count) counts[rule.count]++;
        const finding = rule.check(docPath, m);
        if (finding) findings[rule.findings].push(finding);
    }
}

for (const p of DOCS) for (const rule of RULES) walkRule(p, rule);

// ---- rule 6: the routes and shortcuts the docs promise ---------------------
// A label is a promise. The README listed six surfaces and Alt+1..6 for a month
// after 45bfc0f3 folded four of them into Settings and removed four shortcuts,
// because nothing compared the prose to the code. The code is read, not copied.
findings.routes = [];
const sourceText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const parseShortcuts = (src) => {
    const block = /SURFACE_KEYS[^=]*=\s*\{([^}]*)\}/.exec(src);
    const keys = new Map();
    if (!block) return keys;
    const re = /'(\d)'\s*:\s*'([a-z]+)'/g;
    let k;
    while ((k = re.exec(block[1]))) keys.set(k[1], k[2]);
    return keys;
};
const parseRoutes = (src) => {
    const m = /const VALID[^=]*=\s*\[([^\]]*)\]/.exec(src);
    return m ? [...m[1].matchAll(/'([a-z]+)'/g)].map((x) => x[1]) : [];
};
const SHORTCUTS = parseShortcuts(sourceText('src/components/shell/useAppShortcuts.ts'));
const ROUTES = parseRoutes(sourceText('src/hooks/useSurface.ts'));
// Retired names that must not come back into the reading path.
const RETIRED = ['the six surfaces', 'candidate → confirmed → retired', 'draft gates'];

const shortcutFindings = (docRel, text) => {
    const out = [];
    for (const m of text.matchAll(/Alt\+(\d)\b/g)) {
        counts.shortcuts = (counts.shortcuts || 0) + 1;
        if (!SHORTCUTS.has(m[1])) out.push(`${docRel}: Alt+${m[1]} is not a shortcut (useAppShortcuts › SURFACE_KEYS)`);
    }
    // `id` … Alt+N in one cell or clause: the key must open that route.
    for (const m of text.matchAll(/`([a-z]+)`[^`\n|]{0,12}?(?:\|\s*)?Alt\+(\d)\b/g)) {
        const opens = SHORTCUTS.get(m[2]);
        if (opens && opens !== m[1]) out.push(`${docRel}: Alt+${m[2]} opens \`${opens}\`, not \`${m[1]}\``);
    }
    return out;
};
const retiredFindings = (docRel, text) =>
    RETIRED.filter((phrase) => text.toLowerCase().includes(phrase)).map((phrase) => `${docRel}: retired phrase "${phrase}"`);

for (const p of DOCS) {
    const rel = scriptDirRel(p);
    findings.routes.push(...shortcutFindings(rel, textOf(p)), ...retiredFindings(rel, textOf(p)));
}
const README_TEXT = textOf(path.join(ROOT, 'README.md'));
for (const id of ROUTES) {
    if (!README_TEXT.includes(`\`${id}\``)) findings.routes.push(`README.md: route \`${id}\` (useSurface › VALID) is not named`);
}

// ---- rule 7: the feature map names testids that exist --------------------
findings.featureMap = [];
const SRC_TEXT = (() => {
    const parts = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const abs = path.join(dir, e.name);
            if (e.isDirectory()) walk(abs);
            else if (/\.(tsx?|jsx?)$/.test(e.name)) parts.push(fs.readFileSync(abs, 'utf8'));
        }
    };
    walk(path.join(ROOT, 'src'));
    return parts.join('\n');
})();
/** Does `id` (or, with a trailing `*`, its prefix) occur as a quoted string in src? */
function testidExists(id, src = SRC_TEXT) {
    if (id.endsWith('*')) {
        const prefix = id.slice(0, -1);
        return ['\'', '"', '`'].some((q) => src.includes(q + prefix));
    }
    return ['\'', '"', '`'].some((q) => src.includes(q + id + q));
}
function featureMapFindings(rel, text, src = SRC_TEXT) {
    const out = [];
    for (const line of text.split('\n')) {
        if (!line.startsWith('|')) continue;
        const cells = line.split('|');
        const ids = cells[cells.length - 2] || '';
        for (const m of ids.matchAll(/`([a-z][a-z0-9-]*\*?)`/g)) {
            counts.testids = (counts.testids || 0) + 1;
            if (!testidExists(m[1], src)) out.push(`${rel}: testid \`${m[1]}\` is not in src/`);
        }
    }
    return out;
}
const FEATURE_MAP = 'docs/engineering/feature-map.md';
findings.featureMap.push(...featureMapFindings(FEATURE_MAP, textOf(path.join(ROOT, FEATURE_MAP))));

const AGENTS = textOf(path.join(ROOT, 'AGENTS.md'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
let gm;
const GATE_RE = /npm run ([a-z0-9:._-]+)/g;
while ((gm = GATE_RE.exec(AGENTS))) {
    counts.gates++;
    if (!pkg.scripts[gm[1]]) findings.gates.push(`AGENTS.md names a missing script: npm run ${gm[1]}`);
}

// ---- reach controls --------------------------------------------------------
const controls = [];
const control = (name, ok) => { controls.push({ name, ok: !!ok }); };
const AGENTS_ABS = path.join(ROOT, 'AGENTS.md');
control('link resolver accepts a real link', linkResolves(AGENTS_ABS, 'docs/README.md'));
control('link resolver rejects a missing file', !linkResolves(AGENTS_ABS, 'docs/__no_such_doc__.md'));
control('symbol resolver accepts a real citation', citationVerdict('src/App.tsx', 'App').ok);
control('symbol resolver rejects a missing symbol', !citationVerdict('src/App.tsx', '__no_such_symbol__').ok);
control('symbol resolver rejects a missing file', !citationVerdict('src/__no_such_file__.ts', 'App').ok);
control('gate scanner rejects an unknown script', !pkg.scripts['no-such-gate-for-control']);
control('path resolver accepts a real module', !!resolveSource('src/App.tsx') && !!resolveSource('services/learning/skills/writeSkill.ts'));
control('path resolver rejects a deleted module', !resolveSource('services/learning/SkillMemoryService.ts'));
control('link population is real', counts.links >= 25);
control('symbol population is real', counts.symbols >= 150);
control('path population is real', counts.paths >= 60);
control('shortcut parser reads SURFACE_KEYS', SHORTCUTS.size >= 2 && SHORTCUTS.get('1') === 'trade');
control('route parser reads useSurface › VALID', ROUTES.includes('trade') && ROUTES.length >= 3);
control('shortcut rule rejects a key that does not exist', shortcutFindings('control', 'press Alt+9').length === 1);
control('shortcut rule rejects a key paired with the wrong route', shortcutFindings('control', '| `agents` | Alt+1 |').length === 1);
control('shortcut rule accepts a real pairing', shortcutFindings('control', '**Analyze** (`trade`, Alt+1)').length === 0);
control('feature-map rule rejects a missing testid', featureMapFindings('control', '| x | `no-such-testid-anywhere` |').length === 1);
control('feature-map rule accepts a real testid and a real prefix', featureMapFindings('control', '| x | `composer-input`, `signal-expand-*` |').length === 0);
control('feature-map population is real', (counts.testids || 0) >= 80);
control('retired-phrase rule sees a retired phrase', retiredFindings('control', 'The Six Surfaces').length === 1);

// ---- report ----------------------------------------------------------------
const failedControls = controls.filter((c) => !c.ok);
const failed =
    Object.values(findings).reduce((n, list) => n + list.length, 0) + failedControls.length;

console.log(`docs: ${counts.docs} live files, ${counts.links} relative links, ${counts.symbols} symbol citations, ${counts.paths} module paths, ${counts.gates} gate names, ${counts.shortcuts || 0} shortcuts, ${counts.testids || 0} feature-map testids`);
for (const [key, list] of Object.entries(findings)) {
    for (const f of list) console.log(`  ${key.toUpperCase()} ${f}`);
}
for (const c of failedControls) console.log(`  CONTROL FAILED ${c.name}`);
console.log(`reach controls: ${controls.length - failedControls.length}/${controls.length} passed`);

if (failed) {
    console.error(`DOC CHECK FAIL — ${failed} finding(s)`);
    process.exit(1);
}
console.log('DOC CHECK OK — links resolve, symbol citations exist, every named module is a file, gate names are real, no line-number citations, the routes and shortcuts the docs promise exist, and the feature-map testids are real.');
