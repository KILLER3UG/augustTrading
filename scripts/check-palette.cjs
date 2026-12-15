#!/usr/bin/env node
/**
 * check-palette — the monochrome doctrine, locked against drift.
 *
 * WHY THIS EXISTS. The 2026-11-19 sweep removed every decorative hue from the
 * chrome (amber/cyan/pink/violet/teal/yellow/sky/orange utilities → their zinc
 * step), but the sweep was a one-time manual edit: nothing stopped a hue from
 * creeping back in the next component. The doctrine is strict — green/red are
 * reserved for candles, price/PnL and Long/Short/Approve/Reject/WIN-LOSS
 * semantics; everything else reads in ink. This gate scans the component tree
 * for forbidden Tailwind hue utilities and fails on any hit, so the sweep stays
 * swept. It is a ratchet locked at ZERO: the baseline is 0 and only goes down.
 *
 * WHAT IT SCANS. `src/components/**\/*.{ts,tsx}` and `src/App.tsx` — the
 * rendered chrome, including .ts helpers that return class strings. A hue utility is a forbidden hue name followed by a scale step
 * (`amber-300`, `cyan-500/10`, `accent-pink-400`). Semantic `emerald-*`/`rose-*`
 * and the neutral `zinc-*` ramp are NOT forbidden. The legacy `--color-cyan-*`
 * CSS tokens in `src/index.css` are out of scope: this gate reads component
 * utilities, not the theme's variable definitions.
 *
 * REACH CONTROL. A scanner that silently stops matching reports `0 violations`
 * forever. Before scanning the tree, the same matcher runs over an inline
 * fixture carrying one of each forbidden hue plus a semantic and a neutral
 * control, and must flag exactly the forbidden set — and the file count must
 * clear a floor — or the gate fails as broken rather than green.
 *
 * RAW SURFACES. Since the 2026-12-15 token sweep (open-items O-84) the ground
 * and the panel are `bg-surface-page` / `bg-surface-panel`; a raw
 * `bg-zinc-950` / `bg-zinc-900` (any opacity) fails like a hue does.
 *
 * RAW RADII. The radius ramp (`--radius-*` in `src/index.css`, plus `lg`/`xl`)
 * is the only scale (open-items O-86): `rounded-sm`/`-md`/`-2xl` or an
 * arbitrary `rounded-[Npx]` fails.
 *
 * RAW TONES. Emerald/rose reach the chrome only through `src/utils/runStatus.ts`
 * › `TONE` (open-items O-89): a raw `text-rose-400` / `hover:bg-emerald-500/20`
 * in a component fails.
 *
 * Usage: node scripts/check-palette.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

/** The decorative hues the doctrine bans from the chrome. Semantic green/red
 *  (emerald/rose) and the neutral zinc ramp are deliberately absent. */
const FORBIDDEN_HUES = ['amber', 'cyan', 'pink', 'fuchsia', 'violet', 'purple', 'sky', 'teal', 'yellow', 'orange'];

/** A hue utility: a forbidden hue name + a scale step, as a whole token. The
 *  leading boundary keeps `amber-300` out of a longer word; the step keeps a
 *  bare prose mention of "amber" from tripping the gate. */
const HUE_TOKEN = new RegExp(`\\b(?:${FORBIDDEN_HUES.join('|')})-\\d{2,3}\\b`, 'g');

/** Glassmorphism (DESIGN.md › Anti-patterns 1): any `backdrop-blur` utility,
 *  bare or stepped, and a `backdrop-filter` / `backdropFilter` style declaration. */
const BLUR_TOKEN = /\bbackdrop-blur(?:-\[[^\]\s]*\]|-[a-z0-9]+)?|backdrop-?[fF]ilter\s*:/g;

const SCAN_ROOTS = ['src/components'];
const SCAN_FILES = ['src/App.tsx'];
const TSX = /\.(ts|tsx)$/;

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');

const walk = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(abs));
        else if (TSX.test(entry.name)) out.push(abs);
    }
    return out;
};

/** Raw surface steps (DESIGN.md › Surface ladder). The ground and the panel
 *  are spoken as `bg-surface-page` / `bg-surface-panel` — the token names the
 *  dormant light mapping in `src/index.css` re-points — never as the zinc step
 *  they happen to equal today. Opacity variants (`bg-zinc-900/50`) count. */
const RAW_SURFACE_TOKEN = /\bbg-zinc-9[05]0\b/g;

/** Raw radii (DESIGN.md › Hairlines and radii). The ramp is the `--radius-*`
 *  tokens in `src/index.css` (`badge`, `control`, `card`, `bubble`,
 *  `composer`) plus Tailwind's `lg`/`xl`, `full` and `none`. Any other step
 *  (`rounded-sm`, `-md`, `-2xl`, `-3xl`) or an arbitrary `rounded-[6px]`, on
 *  any side or corner, is a radius outside the concentric scale. A bare
 *  `rounded` is not matched: it collides with the English word in comments. */
const RAW_RADIUS_TOKEN = /\brounded(?:-(?:tl|tr|bl|br|ss|se|es|ee|t|r|b|l|s|e))?-(?:xs|sm|md|2xl|3xl|4xl|\[[^\]\s]*\])(?![\w-])/g;

/** Raw semantic hues (conventions › `utils/runStatus.ts`). Emerald and rose
 *  are allowed in the chrome only as `TONE` roles: a component names an intent
 *  (`TONE.negative.hoverText`) and never spells the step. The chart canvas's
 *  `--color-*` variable names are not utilities and do not match. */
const RAW_TONE_TOKEN = /(?<![\w-])(?:[a-z-]+:)*(?:text|bg|border|ring|shadow|fill|stroke|from|via|to|outline|decoration|divide|placeholder|caret|accent)-(?:rose|emerald|red|green)-\d{2,3}\b/g;

/** The rules, in report order. `kind` is the word a violation prints. */
const RULES = [
    { kind: 'hue utility', re: HUE_TOKEN },
    { kind: 'glassmorphism', re: BLUR_TOKEN },
    { kind: 'raw surface', re: RAW_SURFACE_TOKEN },
    { kind: 'raw radius', re: RAW_RADIUS_TOKEN },
    { kind: 'raw tone', re: RAW_TONE_TOKEN },
];

/** Every forbidden token in a source text, with its 1-based line and kind. */
const findHues = (text) => {
    const hits = [];
    const lines = text.split('\n');
    lines.forEach((line, i) => {
        for (const rule of RULES) {
            rule.re.lastIndex = 0;
            let m;
            while ((m = rule.re.exec(line)) !== null) hits.push({ line: i + 1, token: m[0], kind: rule.kind });
        }
    });
    return hits;
};

/** Debt another track owns, as a ceiling per file and kind. It ratchets: a
 *  file over its ceiling fails, a file under it prints the lower number to
 *  write here. `src/App.tsx` was split by Track 1 (open-items O-105, landed
 *  2026-12-15); its two remaining raw surfaces are the shell root and <main>. */
const KNOWN_DEBT = {
    'src/App.tsx': { 'raw surface': 2 },
};

/** Prove the matcher still sees a forbidden hue and still ignores the controls. */
const reachControl = () => {
    const fixture = [
        'text-amber-300 bg-cyan-500/10 border-pink-400',
        'accent-fuchsia-400 from-violet-500 to-purple-400',
        'text-sky-300 fill-teal-300 stroke-yellow-400 ring-orange-400',
        'text-zinc-400 bg-zinc-800 text-zinc-100', // controls: must NOT flag
        'the amber warning and the cyan info hue', // prose, no step: must NOT flag
        'backdrop-blur backdrop-blur-md backdrop-blur-[2px]', // glassmorphism: must flag all three
        "style={{ backdropFilter: 'blur(4px)' }}", // inline style: must flag
        'a backdrop-filtered ancestor', // prose: must NOT flag
        'bg-zinc-950 hover:bg-zinc-900/50', // raw surface: must flag both
        'bg-surface-page bg-surface-panel/50 bg-zinc-800 bg-zinc-9000', // tokens, a raised step, a non-step: must NOT flag
        'rounded-sm rounded-t-md rounded-2xl rounded-[6px] rounded-tl-[3px]', // raw radii: must flag all five
        'rounded-badge rounded-control rounded-t-card rounded-lg rounded-xl rounded-full rounded-none a rounded card', // the ramp and prose: must NOT flag
        'hover:bg-rose-500/10 border-emerald-400', // raw tones: must flag both
        "chartColor('--color-rose-500') TONE.negative.text", // a canvas variable and a role: must NOT flag
    ].join('\n');
    const hits = findHues(fixture);
    const flagged = hits.map(h => h.token).sort();
    const expected = [
        'amber-300', 'cyan-500', 'pink-400', 'fuchsia-400', 'violet-500',
        'purple-400', 'sky-300', 'teal-300', 'yellow-400', 'orange-400',
        'backdrop-blur', 'backdrop-blur-md', 'backdrop-blur-[2px]', 'backdropFilter:',
        'bg-zinc-950', 'bg-zinc-900',
        'rounded-sm', 'rounded-t-md', 'rounded-2xl', 'rounded-[6px]', 'rounded-tl-[3px]',
        'hover:bg-rose-500', 'border-emerald-400',
    ].sort();
    const ok = flagged.length === expected.length && flagged.every((t, i) => t === expected[i]);
    return { ok, detail: `${flagged.length}/${expected.length} hue/blur/surface/radius/tone tokens`, flagged };
};

const main = () => {
    const reach = reachControl();
    if (!reach.ok) {
        console.error(`check-palette: REACH CONTROL FAILED — matcher flagged ${reach.detail} (${reach.flagged.join(', ')})`);
        console.error('The gate is broken, not the tree. Fix findHues before trusting a green run.');
        process.exit(1);
    }

    const files = [
        ...SCAN_ROOTS.flatMap(root => {
            const abs = path.join(ROOT, root);
            return fs.existsSync(abs) ? walk(abs) : [];
        }),
        ...SCAN_FILES.map(f => path.join(ROOT, f)).filter(f => fs.existsSync(f)),
    ];
    const FLOOR = 100;
    if (files.length < FLOOR) {
        console.error(`check-palette: only ${files.length} component files found (floor ${FLOOR}).`);
        console.error('A scan with a collapsed population reports 0 violations by construction.');
        process.exit(1);
    }

    const violations = [];
    const notes = [];
    for (const file of files) {
        const text = fs.readFileSync(file, 'utf8');
        const relFile = rel(file);
        const hits = findHues(text);
        const debt = KNOWN_DEBT[relFile] || {};
        for (const kind of Object.keys(debt)) {
            const count = hits.filter(h => h.kind === kind).length;
            if (count <= debt[kind]) {
                if (count < debt[kind]) notes.push(`  ${relFile}: ${kind} ${count} (ceiling ${debt[kind]}) — lower KNOWN_DEBT to ${count}`);
            } else {
                for (const hit of hits.filter(h => h.kind === kind)) violations.push({ file: relFile, ...hit, over: `${count} > ceiling ${debt[kind]}` });
            }
        }
        for (const hit of hits) if (!(hit.kind in debt)) violations.push({ file: relFile, ...hit });
    }

    console.log(`check-palette: reach control ${reach.detail}; ${files.length} component files scanned.`);
    for (const n of notes) console.log(n);
    if (violations.length > 0) {
        for (const v of violations) console.error(`  ${v.file}:${v.line} forbidden ${v.kind} ${v.token}${v.over ? ` (${v.over})` : ''}`);
        console.error(`\ncheck-palette: ${violations.length} violation(s) — the chrome reads in ink (semantic emerald/rose excepted), with no backdrop blur, on the surface, radius and TONE tokens.`);
        process.exit(1);
    }
    console.log('check-palette: OK — zero forbidden hues, zero backdrop blur and zero raw surface steps, radii or semantic tones in the chrome (baseline locked at 0).');
};

main();