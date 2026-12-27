#!/usr/bin/env node
/**
 * check-boundaries: the import rules, checked with the TypeScript parser.
 * - `any`: not even a type may cross. For code that runs elsewhere (the Vite config), and for types and schemas, which
 *   everything imports.
 * - `value`: a type may cross, because it is gone after the build. A value may not.
 * - No circular imports between files that load at once.
 * - File sizes: see scripts/file-size-ceilings.json. A listed file may only shrink, any other may have 450 lines.
 * The checks test themselves first, so that a broken one can't report zero problems.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const { walk, resolveSpecifier } = require('./repo-scan.cjs');

const ROOT = path.resolve(__dirname, '..');

/** `from` is a repo-relative directory; `to` entries are repo-relative prefixes. */
const RULES = [
    {
        from: 'src/types',
        to: ['src/services', 'src/components', 'src/hooks', 'src/schemas', 'src/constants', 'src/utils'],
        kind: 'any',
        why: 'types are the shared vocabulary; they may not depend on an implementation',
    },
    {
        from: 'src/schemas',
        to: ['src/services', 'src/components', 'src/hooks'],
        kind: 'any',
        why: 'a boundary schema knows shapes, not services or screens',
    },
    {
        from: 'src/utils',
        to: ['src/components'],
        kind: 'any',
        why: 'utils are imported by services; a component import drags the UI into them',
    },
    {
        from: 'src/services',
        to: ['src/components'],
        kind: 'value',
        why: 'a service may take a component TYPE; importing a component VALUE pulls the render layer into a service',
    },
    {
        from: 'src/services',
        to: ['src/hooks'],
        kind: 'value',
        why: 'a service may take a hook TYPE; a hook value is React state, not service logic',
    },
    {
        from: 'src/hooks',
        to: ['src/components'],
        kind: 'value',
        why: 'a hook may take a component TYPE; a component value would invert the render tree',
    },
    {
        from: 'shared',
        to: ['src'],
        kind: 'any',
        why: 'shared runs under Node (the Vite config, tests); it cannot depend on the app',
    },
    {
        from: 'agentClient',
        to: ['src'],
        kind: 'any',
        why: 'the agent client runs under node outside the app; it cannot load the renderer',
    },
];

/** The folders to read. A `require('../src/…')` in a .cjs file would fail at start, and tsc does not see it. */
const SCAN_ROOTS = ['src', 'shared', 'agentClient'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'target', '.probe-artifacts', '.git', 'test-results']);
const TS_EXT = /\.(ts|tsx)$/;
const CJS_EXT = /\.cjs$/;

const rel = (abs) => path.relative(ROOT, abs).replace(/\\/g, '/');

/** The imports of one file, and whether each is only a type. */
const collectImports = (filePath, text, scriptKind) => {
    const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKind);
    const found = [];
    const add = (node, spec, kind, lazy = false) => {
        if (!spec) return;
        found.push({
            spec,
            kind,
            // A dynamic import() loads on first call, after both modules have
            // evaluated, so it cannot close a load-order cycle.
            lazy,
            line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        });
    };
    const visit = (node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
            const clause = node.importClause;
            let kind = 'value';
            if (clause?.isTypeOnly) kind = 'type';
            else if (clause && ts.isNamedImports(clause.namedBindings ?? {})
                && clause.namedBindings.elements.length > 0
                && clause.namedBindings.elements.every(spec => spec.isTypeOnly)) {
                kind = 'type';
            }
            add(node, node.moduleSpecifier.text, kind);
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
            let kind = 'value';
            if (node.isTypeOnly) kind = 'type';
            else if (node.exportClause && ts.isNamedExports(node.exportClause)
                && node.exportClause.elements.length > 0
                && node.exportClause.elements.every(spec => spec.isTypeOnly)) {
                kind = 'type';
            }
            add(node, node.moduleSpecifier.text, kind);
        } else if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])) {
            const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
            const requireCall = ts.isIdentifier(node.expression) && node.expression.text === 'require';
            if (dynamicImport || requireCall) add(node, node.arguments[0].text, 'value', dynamicImport);
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
};

/** The reader must find all six kinds of import in this sample. */
const reachControl = () => {
    const fixture = [
        "import { a } from './value';",
        "import type { A } from './type';",
        "import { type A2, b } from './mixed';",
        "import('./dynamic');",
        "const c = require('./cjs');",
        "export type { T } from './exportType';",
    ].join('\n');
    const kinds = collectImports('reach-control.ts', fixture, ts.ScriptKind.TS).map(edge => edge.kind);
    const expected = ['value', 'type', 'value', 'value', 'value', 'type'];
    return {
        ok: kinds.length === expected.length && kinds.every((kind, i) => kind === expected[i]),
        detail: kinds.join(','),
    };
};

/**
 * The circular imports in `graph` (file to the files it loads at once), by Tarjan's method. No recursion, so a long
 * chain is fine.
 */
const findCycles = (graph) => {
    const index = new Map();
    const low = new Map();
    const onStack = new Set();
    const stack = [];
    const cycles = [];
    let next = 0;
    for (const root of graph.keys()) {
        if (index.has(root)) continue;
        const work = [{ v: root, i: 0 }];
        index.set(root, next); low.set(root, next); next += 1;
        stack.push(root); onStack.add(root);
        while (work.length > 0) {
            const frame = work[work.length - 1];
            const targets = graph.get(frame.v) ?? [];
            if (frame.i < targets.length) {
                const w = targets[frame.i++];
                if (!graph.has(w)) continue;
                if (!index.has(w)) {
                    index.set(w, next); low.set(w, next); next += 1;
                    stack.push(w); onStack.add(w);
                    work.push({ v: w, i: 0 });
                } else if (onStack.has(w)) {
                    low.set(frame.v, Math.min(low.get(frame.v), index.get(w)));
                }
                continue;
            }
            work.pop();
            if (work.length > 0) {
                const parent = work[work.length - 1].v;
                low.set(parent, Math.min(low.get(parent), low.get(frame.v)));
            }
            if (low.get(frame.v) !== index.get(frame.v)) continue;
            const component = [];
            let w;
            do { w = stack.pop(); onStack.delete(w); component.push(w); } while (w !== frame.v);
            if (component.length > 1 || targets.includes(frame.v)) cycles.push(component.sort());
        }
    }
    return cycles;
};

/** The finder must find exactly the circle in this sample. */
const cycleReachControl = () => {
    const fixture = new Map([
        ['a', ['b']], ['b', ['c']], ['c', ['a']], ['d', ['a', 'd']], ['e', ['a']],
    ]);
    const found = findCycles(fixture).map(c => c.join('>')).sort();
    return { ok: found.join(' ') === 'a>b>c d', detail: found.join(' ') || 'none' };
};

/** A new file may be at most this many lines. */
const FILE_LINE_CAP = 450;
/** Files already over the cap, each with the line count it may not exceed. */
const CEILINGS_PATH = path.join(__dirname, 'file-size-ceilings.json');

/** Lines as `wc -l` counts them, plus a last line with no newline. */
const countLines = (text) => {
    if (text.length === 0) return 0;
    const breaks = (text.match(/\n/g) || []).length;
    return text.endsWith('\n') ? breaks : breaks + 1;
};

/** What is wrong with the size of one file, or null. `ceiling` is its entry in file-size-ceilings.json, if it has one. */
const judgeFileSize = ({ lines, ceiling, cap }) => {
    if (ceiling === undefined) {
        return lines > cap ? `over the ${cap}-line cap — split it.` : null;
    }
    if (lines > ceiling) return `grew past its ceiling of ${ceiling} — split it, never raise the ceiling.`;
    if (lines <= cap) return `now at or under the ${cap}-line cap — remove its entry from file-size-ceilings.json.`;
    // The same 10% stale band check:bundle uses: a ceiling far above the file stops ratcheting.
    if (lines < ceiling * 0.9) return `shrank well below its ceiling of ${ceiling} — lower the ceiling to ${lines}.`;
    return null;
};

/** Each sample must get the verdict it names. */
const fileSizeControl = () => {
    const cases = [
        [{ lines: 451, ceiling: undefined, cap: 450 }, 'split'],
        [{ lines: 450, ceiling: undefined, cap: 450 }, null],
        [{ lines: 601, ceiling: 600, cap: 450 }, 'split'],
        [{ lines: 600, ceiling: 600, cap: 450 }, null],
        [{ lines: 440, ceiling: 600, cap: 450 }, 'remove'],
        [{ lines: 500, ceiling: 600, cap: 450 }, 'lower'],
    ];
    const wrong = cases.filter(([input, want]) => {
        const got = judgeFileSize(input);
        return want === null ? got !== null : !(got && got.includes(want));
    });
    return { ok: wrong.length === 0, detail: wrong.map(([i]) => JSON.stringify(i)).join(' ') };
};

const rulesFor = (file) => RULES.filter(rule => file === rule.from || file.startsWith(`${rule.from}/`));

const matchesTarget = (resolved, target) => resolved === target || resolved.startsWith(`${target}/`);

const main = () => {
    const reach = reachControl();
    if (!reach.ok) {
        console.error(`check-boundaries: REACH CONTROL FAILED — the collector classified ${reach.detail}`);
        console.error('The gate is broken, not the tree. Fix collectImports before trusting a green run.');
        process.exit(1);
    }
    const cycleReach = cycleReachControl();
    if (!cycleReach.ok) {
        console.error(`check-boundaries: CYCLE REACH CONTROL FAILED — the fixture gave ${cycleReach.detail}, expected a>b>c d`);
        console.error('The gate is broken, not the tree. Fix findCycles before trusting a green run.');
        process.exit(1);
    }
    const sizeReach = fileSizeControl();
    if (!sizeReach.ok) {
        console.error(`check-boundaries: FILE-SIZE CONTROL FAILED — wrong verdict for ${sizeReach.detail}`);
        console.error('The gate is broken, not the tree. Fix judgeFileSize before trusting a green run.');
        process.exit(1);
    }

    const files = SCAN_ROOTS.flatMap(root => {
        const abs = path.join(ROOT, root);
        return fs.existsSync(abs)
            ? walk(abs, { skipDirs: SKIP_DIRS, accept: (name) => TS_EXT.test(name) || CJS_EXT.test(name) })
            : [];
    });
    const FLOOR = 400;
    if (files.length < FLOOR) {
        console.error(`check-boundaries: only ${files.length} files found (floor ${FLOOR}).`);
        console.error('A scan with a collapsed population reports 0 violations by construction.');
        process.exit(1);
    }

    const violations = [];
    let edges = 0;
    /** file → files it imports eagerly (value, not lazy), for the cycle check. */
    const graph = new Map();
    /** `from>to` → the line of that import, to name it in a cycle report. */
    const edgeLines = new Map();
    const ceilings = JSON.parse(fs.readFileSync(CEILINGS_PATH, 'utf8'));
    const sizeProblems = [];
    const scanned = new Set(files.map(rel));
    for (const listed of Object.keys(ceilings)) {
        if (!scanned.has(listed)) sizeProblems.push(`${listed}: listed in file-size-ceilings.json but not found — remove its entry.`);
    }
    for (const file of files) {
        const fileRel = rel(file);
        const rules = rulesFor(fileRel);
        const eager = [];
        graph.set(fileRel, eager);
        const scriptKind = TS_EXT.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.JS;
        const source = fs.readFileSync(file, 'utf8');
        const lines = countLines(source);
        const sizeProblem = judgeFileSize({ lines, ceiling: ceilings[fileRel], cap: FILE_LINE_CAP });
        if (sizeProblem) sizeProblems.push(`${fileRel} (${lines} lines): ${sizeProblem}`);
        for (const edge of collectImports(file, source, scriptKind)) {
            const resolved = resolveSpecifier(ROOT, file, edge.spec, {
                // ?raw / ?worker / ?url are Vite suffixes, stripped by the resolver.
                extensions: ['.ts', '.tsx', '.cjs'],
                indexExtensions: ['.ts', '.tsx'],
            });
            if (!resolved) continue; // a bare package or an unresolvable path: tsc's problem
            edges += 1;
            if (edge.kind === 'value' && !edge.lazy) {
                eager.push(resolved);
                if (!edgeLines.has(`${fileRel}>${resolved}`)) edgeLines.set(`${fileRel}>${resolved}`, edge.line);
            }
            for (const rule of rules) {
                if (!rule.to.some(target => matchesTarget(resolved, target))) continue;
                if (rule.kind === 'value' && edge.kind === 'type') continue;
                violations.push({
                    file: fileRel,
                    line: edge.line,
                    spec: edge.spec,
                    resolved,
                    rule,
                    kind: edge.kind,
                });
                break;
            }
        }
    }

    const cycles = findCycles(graph);

    console.log(`check-boundaries: reach control ${reach.detail}; cycle reach ${cycleReach.detail}; ${files.length} files, ${edges} relative and @/ edges, ${RULES.length} rules.`);
    if (violations.length > 0) {
        for (const v of violations) {
            console.error(`  ${v.file}:${v.line} ${v.kind} import ${v.spec} -> ${v.resolved}`);
            console.error(`    ${v.rule.from} -> ${v.rule.to.join(' / ')} (${v.rule.kind}): ${v.rule.why}`);
        }
        console.error(`\ncheck-boundaries: ${violations.length} violation(s).`);
    }
    if (cycles.length > 0) {
        for (const cycle of cycles) {
            console.error(`  import cycle (${cycle.length} file${cycle.length === 1 ? '' : 's'}):`);
            const members = new Set(cycle);
            for (const file of cycle) {
                for (const to of new Set(graph.get(file))) {
                    if (members.has(to)) console.error(`    ${file}:${edgeLines.get(`${file}>${to}`)} -> ${to}`);
                }
            }
        }
        console.error(`\ncheck-boundaries: ${cycles.length} import cycle(s). Break each: move what both sides need into a`);
        console.error('module neither imports, make a type-only import `import type`, or load one side lazily with import().');
    }
    if (sizeProblems.length > 0) {
        for (const problem of sizeProblems) console.error(`  ${problem}`);
        console.error(`\ncheck-boundaries: ${sizeProblems.length} file-size problem(s). New files stay at or under ${FILE_LINE_CAP} lines;`);
        console.error('a listed file may shrink but never grow past its ceiling in scripts/file-size-ceilings.json.');
    }
    if (violations.length > 0 || cycles.length > 0 || sizeProblems.length > 0) process.exit(1);
    console.log(`check-boundaries: OK — every rule holds, no eager import cycle exists, and every file is inside its size ratchet (${Object.keys(ceilings).length} listed, cap ${FILE_LINE_CAP}).`);
};

main();
