#!/usr/bin/env node
/**
 * skill-benchmark — do the shipped skills point at real tools, and does each
 * description get a skill chosen for the right questions? (`npm run bench:skills`)
 *
 * The model never sees a skill's body until it picks one: `skill_index` lists
 * name + description, then `skill_view` loads the body. So a skill fails in
 * two ways, and this bench measures both:
 *
 *   grounding  Every `tool` → `values.…` reference in a SKILL.md body (the
 *              shape of a desk tool's result), and every backticked get_/scan_/
 *              run_/propose_/draw_/… name, is on the tool surface: a desk tool
 *              (deskTools/definitions › DESK_TOOL_DEFINITIONS plus the chart
 *              actions), one of their parameters, or an MCP prompt
 *              (tests/fixtures/mcpPrompts.golden.json). A dangling name sends
 *              the model to a tool that is not there. Any finding exits 1.
 *   coverage   Every skill has routing cases in tests/fixtures/skillEvals.json
 *              (>= 3 should, >= 2 shouldNot). Exits 1 when one is missing.
 *   routing    Each case prompt is routed to one skill or none, and scored:
 *              hit rate on `should`, wrong-skill rate on `shouldNot`, and
 *              false triggers on the `none` prompts.
 *                lexical  (always, no key) a stand-in for the index read:
 *                         idf-weighted word overlap with name + description,
 *                         a pick needs >= 2 shared words. It measures whether
 *                         a description shares words with how traders ask.
 *                model    (with AUGUST_EVAL_BASE_URL / _API_KEY / _MODEL) the
 *                         same index the model sees, one call per prompt. This
 *                         is the EVIDENCE line in docs/engineering/benchmarks.md.
 *
 * USAGE
 *   npm run bench:skills                 # grounding + coverage + lexical routing
 *   npm run bench:skills -- --model      # + model routing (needs AUGUST_EVAL_*)
 *   npm run bench:skills -- --json out.json
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CASES_FILE = path.join(ROOT, 'tests', 'fixtures', 'skillEvals.json');
const SKILL_DIRS = [path.join(ROOT, 'skills'), path.join(ROOT, 'agentClient', 'skills')];
const TOOL_PREFIX_RE = /^(get|scan|run|propose|draw|set|find|emit|setup|signal|swing|sr)_[a-z0-9_]+$/;

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const option = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };

// ---- inputs -----------------------------------------------------------------

function loadSkills() {
    const skills = [];
    for (const dir of SKILL_DIRS) {
        if (!fs.existsSync(dir)) continue;
        for (const slug of fs.readdirSync(dir)) {
            const file = path.join(dir, slug, 'SKILL.md');
            if (!fs.existsSync(file)) continue;
            const text = fs.readFileSync(file, 'utf8');
            const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
            const field = (k) => (fm && new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(fm[1])?.[1].trim()) || '';
            skills.push({ slug, name: field('name') || slug, description: field('description'), body: fm ? text.slice(fm[0].length) : text, file: path.relative(ROOT, file) });
        }
    }
    return skills;
}

/** The real tool surface, read from the app's definitions (not a copied list):
 *  `tools` (names) and `surface` (names + their parameters + MCP prompts). */
function loadToolSurface() {
    const tmp = path.join(os.tmpdir(), `skill-bench-tools-${process.pid}.cjs`);
    require(path.join(ROOT, 'node_modules', 'esbuild')).buildSync({
        stdin: {
            contents: `export { DESK_TOOL_DEFINITIONS } from './src/services/analysis/deskTools/definitions';
export { CHART_ACTION_TOOL_DEFS } from '../src/services/analysis/deskTools/toolSchemas/chartToolSchemas';`,
            resolveDir: ROOT, loader: 'ts',
        },
        bundle: true, platform: 'node', format: 'cjs', outfile: tmp, logLevel: 'silent',
    });
    try {
        const m = require(tmp);
        const defs = [...m.DESK_TOOL_DEFINITIONS, ...m.CHART_ACTION_TOOL_DEFS];
        const tools = new Set(defs.map((d) => d.name ?? d.function?.name).filter(Boolean));
        const surface = new Set(tools);
        for (const d of defs) {
            const props = (d.parameters ?? d.function?.parameters ?? d.input_schema)?.properties;
            for (const k of Object.keys(props || {})) surface.add(k);
        }
        const golden = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'mcpPrompts.golden.json'), 'utf8'));
        for (const p of Object.values(golden.prompts || {}).flat()) if (p && p.name) surface.add(p.name);
        for (const m2 of JSON.stringify(golden.prompts || {}).matchAll(/"name":"([a-z_]+)"/g)) surface.add(m2[1]);
        return { tools, surface };
    } finally {
        try { fs.unlinkSync(tmp); } catch { /* left in tmp */ }
    }
}

// ---- grounding ----------------------------------------------------------------

function groundingFindings(skill, surface) {
    const cited = new Set();
    for (const m of skill.body.matchAll(/`([a-z][a-z0-9_]*)`\s*(?:→|->)\s*`values\./g)) cited.add(m[1]);
    for (const m of skill.body.matchAll(/`([a-z][a-z0-9_]*)`/g)) if (TOOL_PREFIX_RE.test(m[1])) cited.add(m[1]);
    const dangling = [...cited].filter((t) => !surface.has(t));
    return { cited: [...cited].sort(), dangling };
}

// ---- routing ----------------------------------------------------------------

const STOP = new Set('the a an and or of to in on for with is are be it this that i my me we our you your can do how what when where should now here there at as by from not no any up down just get give has have been was into than then so if its im'.split(' '));
const words = (s) => (s.toLowerCase().match(/[a-z0-9]+/g) || [])
    .map((w) => w.replace(/(ing|ed|es|s)$/, ''))
    .filter((w) => w.length >= 3 && !STOP.has(w));

function lexicalRouter(skills) {
    const docs = skills.map((s) => new Set(words(`${s.name} ${s.slug.replace(/-/g, ' ')} ${s.description}`)));
    const df = new Map();
    for (const d of docs) for (const w of d) df.set(w, (df.get(w) || 0) + 1);
    const idf = (w) => Math.log((skills.length + 1) / ((df.get(w) || 0) + 0.5));
    return async (prompt) => {
        const q = new Set(words(prompt));
        let best = null;
        docs.forEach((d, i) => {
            const shared = [...q].filter((w) => d.has(w));
            const score = shared.reduce((n, w) => n + idf(w), 0);
            if (shared.length >= 2 && (!best || score > best.score)) best = { slug: skills[i].slug, score, shared };
        });
        return best ? best.slug : null;
    };
}

function modelRouter(skills, cfg) {
    const ab = require('./ablation.cjs');
    const index = skills.map((s) => `- ${s.slug}: ${s.name} — ${s.description}`).join('\n');
    const system = 'You route a trader\'s message to at most one skill before answering it. '
        + 'You see only the skill index (slug: name — description). Load a skill only when its procedure fits the message. '
        + 'Reply with one JSON object and nothing else: {"skill": "<slug>"} or {"skill": null}.\n\nSkill index:\n' + index;
    return async (prompt) => {
        const r = await ab.callModel(cfg, [{ role: 'system', content: system }, { role: 'user', content: prompt }]);
        const m = /\{[\s\S]*\}/.exec(r.text || '');
        try {
            const pick = m ? JSON.parse(m[0]).skill : null;
            return skills.some((s) => s.slug === pick) ? pick : null;
        } catch { return null; }
    };
}

async function scoreRouting(route, cases) {
    const perSkill = {};
    let should = 0, shouldHit = 0, wrong = 0, wrongOf = 0, falseTrig = 0;
    for (const [slug, c] of Object.entries(cases.skills)) {
        const row = { should: c.should.length, hit: 0, misses: [], shouldNot: c.shouldNot.length, wrong: 0 };
        for (const p of c.should) {
            const got = await route(p);
            if (got === slug) row.hit++; else row.misses.push({ prompt: p, got });
        }
        for (const p of c.shouldNot) if ((await route(p)) === slug) row.wrong++;
        should += row.should; shouldHit += row.hit; wrong += row.wrong; wrongOf += row.shouldNot;
        perSkill[slug] = row;
    }
    const noneMisfires = [];
    for (const p of cases.none) { const got = await route(p); if (got) { falseTrig++; noneMisfires.push({ prompt: p, got }); } }
    return {
        perSkill, noneMisfires,
        hitRate: should ? shouldHit / should : 0,
        wrongRate: wrongOf ? wrong / wrongOf : 0,
        falseTriggerRate: cases.none.length ? falseTrig / cases.none.length : 0,
    };
}

// ---- verdicts (declared in docs/engineering/benchmarks.md before any run) -----

const MODEL_LINE = { keepHit: 0.8, keepFalse: 0.1, cutHit: 0.5 };
function modelVerdict(r) {
    const falseAll = Math.max(r.wrongRate, r.falseTriggerRate);
    if (r.hitRate >= MODEL_LINE.keepHit && falseAll <= MODEL_LINE.keepFalse) return 'KEEP';
    if (r.hitRate < MODEL_LINE.cutHit) return 'REWRITE: the descriptions do not get the skills chosen';
    return 'ENHANCE: sharpen the descriptions that miss or misfire';
}

const pct = (x) => `${(x * 100).toFixed(0)}%`;
function printRouting(label, r) {
    console.log(`\n${label}: hit ${pct(r.hitRate)} on should, wrong skill ${pct(r.wrongRate)} on shouldNot, false trigger ${pct(r.falseTriggerRate)} on none`);
    for (const [slug, row] of Object.entries(r.perSkill)) {
        console.log(`  ${slug.padEnd(30)} ${row.hit}/${row.should} hit, ${row.wrong}/${row.shouldNot} wrong`);
        for (const m of row.misses) console.log(`      miss → ${m.got ?? 'none'}: ${m.prompt}`);
    }
    for (const m of r.noneMisfires) console.log(`  none → ${m.got}: ${m.prompt}`);
}

// ---- main -----------------------------------------------------------------------

(async () => {
    const skills = loadSkills();
    const { tools, surface } = loadToolSurface();
    const cases = JSON.parse(fs.readFileSync(CASES_FILE, 'utf8'));
    let failed = 0;

    console.log(`bench:skills — ${skills.length} skills, ${tools.size} desk tools`);
    console.log('\ngrounding:');
    const grounding = {};
    for (const s of skills) {
        const g = groundingFindings(s, surface);
        grounding[s.slug] = g;
        console.log(`  ${s.slug.padEnd(30)} ${g.cited.length} tool refs${g.dangling.length ? `, DANGLING: ${g.dangling.join(', ')}` : ', all real'}`);
        failed += g.dangling.length;
    }

    // Reach controls: a scanner that sees nothing would report every skill clean.
    const probe = (body) => groundingFindings({ body }, surface).dangling.length;
    const controls = [
        ['a made-up tool dangles', probe('`get_no_such_tool` → `values.x`') === 1],
        ['a real tool is grounded', probe('`get_regime` → `values.direction`') === 0],
        ['a parameter is not a tool call', probe('(`notional_usd` → `values.impact`)') === 0],
        ['the surface is the real catalogue', tools.size >= 80 && tools.has('trade_math')],
    ];
    for (const [name, ok] of controls) if (!ok) { failed++; console.log(`  CONTROL FAILED ${name}`); }
    console.log(`  reach controls: ${controls.filter(([, ok]) => ok).length}/${controls.length}`);

    console.log('\ncoverage:');
    const groundingFailed = failed;
    for (const s of skills) {
        const c = cases.skills[s.slug];
        const ok = c && c.should.length >= 3 && c.shouldNot.length >= 2;
        if (!ok) { failed++; console.log(`  ${s.slug}: MISSING cases (need >= 3 should, >= 2 shouldNot in tests/fixtures/skillEvals.json)`); }
    }
    for (const slug of Object.keys(cases.skills)) {
        if (!skills.some((s) => s.slug === slug)) { failed++; console.log(`  ${slug}: cases for a skill that does not exist`); }
    }
    if (failed === groundingFailed) console.log('  every skill has its cases');

    const lexical = await scoreRouting(lexicalRouter(skills), cases);
    printRouting('routing, lexical stand-in (no model; how much each description shares with how traders ask)', lexical);

    let model = null;
    if (flag('model')) {
        const cfg = { baseUrl: process.env.AUGUST_EVAL_BASE_URL, apiKey: process.env.AUGUST_EVAL_API_KEY, model: process.env.AUGUST_EVAL_MODEL };
        if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) {
            console.error('\nbench:skills --model needs AUGUST_EVAL_BASE_URL, AUGUST_EVAL_API_KEY and AUGUST_EVAL_MODEL.');
            process.exit(2);
        }
        model = await scoreRouting(modelRouter(skills, cfg), cases);
        printRouting(`routing, model ${cfg.model}`, model);
        console.log(`\nVERDICT (model routing): ${modelVerdict(model)}`);
    } else {
        console.log('\nmodel routing not run (pass --model with AUGUST_EVAL_*): the lexical line is a stand-in, not the verdict.');
    }

    const out = option('json');
    if (out) fs.writeFileSync(out, JSON.stringify({ grounding, lexical, model }, null, 2));

    if (failed) { console.error(`\nbench:skills FAIL — ${failed} grounding/coverage finding(s)`); process.exit(1); }
    console.log('\nbench:skills OK — every skill names real tools and has routing cases.');
})().catch((e) => { console.error(`bench:skills failed: ${e && e.stack || e}`); process.exit(1); });

module.exports = { groundingFindings, words };
