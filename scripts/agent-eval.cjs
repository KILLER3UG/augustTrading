#!/usr/bin/env node
/**
 * agent-eval — score ANY agent harness on frozen past moments
 * (`npm run bench:agents`).
 *
 * Each moment is a (symbol, as-of time T) from the ablation's seeded grid. For
 * every harness, the runner starts `scripts/eval-mcp.cjs` for that moment, a
 * server that only knows bars closed at or before T, and lets the harness
 * decide through it. The decision is graded afterwards, in this process, by the
 * real resolver over the 48h after T (`scripts/ablation.cjs` › `scoreDecision`,
 * costs in R). The harness never sees the outcome tape.
 *
 * HARNESSES (repeat --harness, or comma-separate)
 *   claude   `claude -p` with the eval server as its ONLY MCP server
 *            (--strict-mcp-config), its built-in tools off (--tools ""), tools
 *            auto-approved with --allowedTools mcp__eval__*, prompt on stdin,
 *            run in an empty temp folder.
 *   codex    `codex exec` with the server configured through `-c mcp_servers.eval.*`,
 *            --sandbox read-only, in an empty temp folder. Its shell is NOT off.
 *   gemini   `gemini -p` with the server in the temp folder's .gemini/settings.json
 *            (--allowed-mcp-server-names eval) and its file/shell/web tools
 *            excluded there.
 *   desk     ablation's `callModel` (AUGUST_EVAL_* provider) with the same brief
 *            and the same data, as one packet: the outputs of eval_moment,
 *            get_tape (48×1h), get_indicators (1h) and get_levels, produced by
 *            the same server code in-process. One repair round if the server
 *            refuses its bracket.
 * Every CLI's flags are checked against its own `--help` before any moment
 * runs; a missing flag stops the run instead of silently running unisolated.
 *
 * METRICS per harness (pre-declared in docs/engineering/benchmarks.md):
 *   PRIMARY  net R per decision, with abstain and no-decision at 0, and its
 *            bootstrap 95% CI. A row the harness never got to run (CLI crash,
 *            timeout) is an ERROR: excluded and counted, never a 0.
 *   also     hit rate, Brier (conviction 1-4 → 0.25/0.5/0.7/0.85), the share of
 *            stated levels that match nothing the moment served (within 0.15
 *            ATR), abstain rate, lookahead requests the server refused, and a
 *            paired bootstrap (10k) of the primary metric against `desk`.
 *
 * THE GATE. `--baseline <file>` (an earlier agent-eval JSON) exits non-zero
 * when a harness's primary mean is below the lower bound of the baseline's 95%
 * CI for that harness, or when more than 10% of its moments errored.
 *
 * USAGE
 *   node scripts/agent-eval.cjs --dry-run --harness desk --samples 6
 *   node scripts/agent-eval.cjs --harness claude --harness desk --samples 40 --anchor 2026-12-01
 *   node scripts/agent-eval.cjs --harness claude --samples 40 --anchor 2026-12-01 --baseline .probe-artifacts/agent-eval/agent-eval-<ts>.json
 *   Options: --seed <n> --anchor <iso|ms> --concurrency <n> (default 2)
 *            --timeout-s <n> per CLI run (default 600) --claude-model <id>
 *   --dry-run needs no key and no CLI login: desk decides with the ablation's
 *   momentum stand-in through the in-process packet path; every other harness
 *   is replaced by a scripted client that speaks MCP to a real eval-mcp
 *   process over stdio. The numbers say nothing about any model.
 *
 * OUTPUT  .probe-artifacts/agent-eval/agent-eval-<ts>.json and .md; the
 * per-moment server logs under .probe-artifacts/agent-eval/run-<ts>/.
 *
 * WHAT THIS CANNOT RULE OUT. The server refuses the future, but a harness's
 * own tools are outside it: codex keeps a shell, gemini's exclusions are only
 * as good as its settings, and any model may REMEMBER prices from training.
 * The artifact records each harness's isolation; prefer moments after the
 * model's training cutoff.
 */
'use strict';

const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const ab = require('./ablation.cjs');
const bench = require('./bench-helpers.cjs');
const em = require('./eval-mcp.cjs');

const ROOT = path.resolve(__dirname, '..');
const EVAL_MCP = path.join(__dirname, 'eval-mcp.cjs');
const OUT_DIR = path.join(ROOT, '.probe-artifacts', 'agent-eval');
const { HOUR, HORIZON_HOURS, DECISION_GRID_HOURS, LOOKBACK_DAYS, SYMBOLS, CONFIDENCE_TO_P } = ab;

// ─── declared configuration (docs/engineering/benchmarks.md, before any run) ──
const PRIMARY_METRIC = 'net R per decision (abstain and no-decision = 0; errors excluded)';
const ERROR_SHARE_MAX = 0.10;
const DEFAULT_SEED = 20261215;
const DEFAULT_SAMPLES = 20;
const KNOWN = ['desk', 'claude', 'codex', 'gemini'];

// ─── the brief every harness gets ────────────────────────────────────────
const briefHead = (symbol, asOfIso) => [
    `You are a discretionary crypto perpetual-futures trader making ONE decision on ${symbol} at ${asOfIso} (call it T).`,
    ...em.RULES,
];
const CLI_PROMPT = (symbol, asOfIso) => [
    ...briefHead(symbol, asOfIso),
    'The tools of the MCP server "eval" are your only source: eval_moment, get_tape, get_indicators, get_levels, trade_math. Do not use any other tool, file or website.',
    'Start with eval_moment. Finish by calling submit_signal or abstain exactly once; your reply text is not read.',
].join('\n');
const DESK_SYSTEM = [
    ...briefHead('the symbol below', 'the time below'),
    'Answer with ONE JSON object and nothing else:',
    '{"direction":"long|short","entry":number,"stop":number,"target":number,"conviction":1-4,"thesis":"why, citing the numbers"}',
    'or {"direction":"abstain","reason":"why"}.',
].join('\n');
const deskUser = (symbol, asOfIso, packet) => [
    `Symbol ${symbol}. T = ${asOfIso}. The eval tools' outputs, as of T:`,
    '',
    packet,
    '',
    'Give your one JSON decision now.',
].join('\n');

// ─── arguments ───────────────────────────────────────────────────────────
/** `--harness` repeats; everything else goes through ablation's parser. */
const splitHarnessArgs = (argv) => {
    const harnesses = [];
    const rest = [];
    for (let i = 0; i < argv.length; i++) {
        const t = argv[i];
        if (t === '--harness') {
            const v = argv[i + 1];
            if (v === undefined || v.startsWith('--')) throw new Error('--harness needs a value');
            harnesses.push(...v.split(','));
            i += 1;
        } else if (t.startsWith('--harness=')) {
            harnesses.push(...t.slice('--harness='.length).split(','));
        } else {
            rest.push(t);
        }
    }
    return { harnesses: [...new Set(harnesses.map(h => h.trim()).filter(Boolean))], rest };
};

// ─── running a CLI without a shell where possible ────────────────────────
/** The CLI's executable; on Windows an .exe runs directly and an npm .cmd
 *  shim runs through cmd.exe with every argument quoted. */
const resolveCli = (name) => {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8' });
    if (r.status !== 0) return null;
    const lines = String(r.stdout).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (process.platform !== 'win32') return lines[0] ? { file: lines[0], shell: false } : null;
    const exe = lines.find(l => /\.exe$/i.test(l));
    if (exe) return { file: exe, shell: false };
    const cmd = lines.find(l => /\.(cmd|bat)$/i.test(l));
    return cmd ? { file: cmd, shell: true } : null;
};

/** One argument for cmd.exe → the CRT parser. cmd metacharacters are refused
 *  rather than escaped: nothing the runner passes needs them. */
const winArg = (a) => {
    if (/[%^&|<>!\r\n]/.test(a)) throw new Error(`argument not safe for cmd.exe: ${a}`);
    if (a !== '' && !/[\s"]/.test(a)) return a;
    return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
};

const runCli = (cli, args, { cwd, stdin = '', timeoutMs = 600_000 } = {}) => new Promise((resolve) => {
    const child = spawn(cli.shell ? `"${cli.file}"` : cli.file, cli.shell ? args.map(winArg) : args, {
        cwd, shell: cli.shell, windowsHide: true, env: { ...process.env },
    });
    let stdout = '';
    let stderr = '';
    const cap = (s, d) => (s.length > 200_000 ? s : s + String(d));
    child.stdout.on('data', (d) => { stdout = cap(stdout, d); });
    child.stderr.on('data', (d) => { stderr = cap(stderr, d); });
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        else child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: `${stderr}\n${e.message}`, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr, timedOut }); });
    child.stdin.on('error', () => { /* a CLI that never reads stdin */ });
    child.stdin.end(stdin);
});

/** The eval server's own command line for one moment. */
const serverArgs = (s, si, harness, resultsFile) => [
    EVAL_MCP, '--symbol', s.symbol, '--as-of', String(s.decisionTime),
    '--results', resultsFile, '--harness', harness, '--moment-id', String(si),
];

const toml = (v) => JSON.stringify(v); // a JSON string is a valid TOML basic string

/** Each CLI harness: the help it is checked against, the flags it must list,
 *  what isolation it gets, and its command line for one moment. */
const CLI_HARNESSES = {
    claude: {
        cli: 'claude',
        help: ['--help'],
        flags: ['--print', '--mcp-config', '--strict-mcp-config', '--allowedTools', '--tools', '--no-session-persistence', '--output-format'],
        isolation: 'eval server only (--strict-mcp-config); built-in tools off (--tools ""); empty temp folder',
        prepare: ({ cwd, server, opts }) => {
            const config = path.join(cwd, '..', `${path.basename(cwd)}.mcp.json`);
            fs.writeFileSync(config, JSON.stringify({ mcpServers: { eval: { type: 'stdio', command: process.execPath, args: server } } }));
            return [
                '-p', '--mcp-config', config, '--strict-mcp-config',
                '--allowedTools', 'mcp__eval__*', '--tools', '',
                '--no-session-persistence', '--output-format', 'json',
                ...(opts.claudeModel ? ['--model', opts.claudeModel] : []),
            ];
        },
        // `--output-format json` ends with one result object: keep its accounting.
        meta: (stdout) => {
            try {
                const j = JSON.parse(stdout.trim().split(/\r?\n/).pop());
                return { costUsd: j.total_cost_usd ?? null, turns: j.num_turns ?? null, models: j.modelUsage ? Object.keys(j.modelUsage) : null, isError: j.is_error ?? null };
            } catch { return null; }
        },
    },
    codex: {
        cli: 'codex',
        help: ['exec', '--help'],
        flags: ['--config', '--sandbox', '--skip-git-repo-check', '--cd'],
        isolation: 'eval server via -c mcp_servers.eval.*; --sandbox read-only; empty temp folder. Its shell is NOT off: it can read files outside the server',
        prepare: ({ cwd, server }) => [
            'exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--cd', cwd,
            '-c', `mcp_servers.eval.command=${toml(process.execPath)}`,
            '-c', `mcp_servers.eval.args=[${server.map(toml).join(',')}]`,
            '-c', 'approval_policy="never"',
            '-',
        ],
        meta: () => null,
    },
    gemini: {
        cli: 'gemini',
        help: ['--help'],
        flags: ['--prompt', '--allowed-mcp-server-names'],
        isolation: 'eval server via the temp folder\'s .gemini/settings.json (trusted); shell/file/web tools excluded there (not verified on this machine)',
        prepare: ({ cwd, server }) => {
            const excluded = ['run_shell_command', 'read_file', 'read_many_files', 'list_directory', 'glob', 'search_file_content', 'web_fetch', 'google_web_search', 'write_file', 'replace', 'save_memory'];
            fs.mkdirSync(path.join(cwd, '.gemini'), { recursive: true });
            fs.writeFileSync(path.join(cwd, '.gemini', 'settings.json'), JSON.stringify({
                mcpServers: { eval: { command: process.execPath, args: server, trust: true } },
                excludeTools: excluded,
            }));
            return ['--prompt', 'Follow the instructions above.', '--allowed-mcp-server-names', 'eval'];
        },
        meta: () => null,
    },
};

/** Check a CLI's flags against its own help. Returns { cli, missing, error }. */
const checkCli = (name) => {
    const h = CLI_HARNESSES[name];
    const cli = resolveCli(h.cli);
    if (!cli) return { error: `${h.cli} is not on PATH` };
    const r = spawnSync(cli.shell ? `"${cli.file}"` : cli.file, h.help, { encoding: 'utf8', shell: cli.shell, windowsHide: true, timeout: 60_000 });
    const help = `${r.stdout || ''}\n${r.stderr || ''}`;
    const missing = h.flags.filter(f => !help.includes(f));
    if (missing.length) return { cli, error: `${h.cli} ${h.help.join(' ')} does not list ${missing.join(', ')} — the command line in scripts/agent-eval.cjs needs updating` };
    return { cli };
};

// ─── reading a moment's server log ───────────────────────────────────────
const readState = (file) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};

// ─── the dry-run stand-ins ───────────────────────────────────────────────
/** A scripted MCP client: initialize, list, read, decide — the wire a CLI
 *  would use, against a real eval-mcp process. */
const standInStdioAgent = (server, timeoutMs) => new Promise((resolve) => {
    const child = spawn(process.execPath, server, { windowsHide: true });
    let buf = '';
    let nextId = 1;
    const waiting = new Map();
    const timer = setTimeout(() => { child.kill(); resolve({ error: 'stand-in agent timed out' }); }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
                const msg = JSON.parse(line);
                const w = waiting.get(msg.id);
                if (w) { waiting.delete(msg.id); w(msg); }
            } catch { /* not a protocol line */ }
        }
    });
    child.stderr.on('data', () => { /* server logs */ });
    const rpc = (method, params) => new Promise((res) => {
        const id = nextId++;
        waiting.set(id, res);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    const call = async (name, args) => {
        const r = await rpc('tools/call', { name, arguments: args });
        if (r.error) throw new Error(r.error.message);
        return { isError: r.result.isError, json: r.result.isError ? null : JSON.parse(r.result.content[0].text), text: r.result.content[0].text };
    };
    (async () => {
        await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'stand-in' }, capabilities: {} });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        await rpc('tools/list', {});
        await call('eval_moment', {});
        const tape = await call('get_tape', { interval: '1h', bars: 48 });
        const ind = await call('get_indicators', { interval: '1h' });
        if (tape.isError || ind.isError || !ind.json.atr14) {
            await call('abstain', { reason: `stand-in: data unavailable (${tape.isError ? tape.text : ind.text})` });
        } else {
            const candles = tape.json.rows.map(r => ({ close: r[4] }));
            const d = ab.standInDecision(candles, ind.json.atr14);
            await call('submit_signal', { direction: d.direction, entry: d.entry, stop: d.stop, target: d.target, conviction: d.confidence, thesis: 'stand-in: 12-bar momentum, 1 ATR stop, 2 ATR target' });
        }
        child.stdin.end();
    })().then(() => { clearTimeout(timer); resolve({}); }, (e) => { clearTimeout(timer); child.kill(); resolve({ error: e.message }); });
});

// ─── the desk ────────────────────────────────────────────────────────────
/** The desk's JSON answer as the tool call it stands for. */
const deskCall = (reply) => {
    const match = String(reply || '').match(/\{[\s\S]*\}/);
    if (!match) return null;
    let d;
    try { d = JSON.parse(match[0]); } catch { return null; }
    if (d.direction === 'abstain') return { tool: 'abstain', args: { reason: String(d.reason || d.thesis || 'abstained without a reason') } };
    return {
        tool: 'submit_signal',
        args: {
            direction: d.direction, entry: Number(d.entry), stop: Number(d.stop), target: Number(d.target),
            conviction: Number(d.conviction ?? d.confidence), thesis: String(d.thesis || ''),
        },
    };
};

const runDesk = async ({ m, s, si, resultsFile, dryRun, cfg, prep }) => {
    const moment = em.createMoment({ m, md: m.md, symbol: s.symbol, asOf: s.decisionTime, harness: 'desk', momentId: String(si), resultsFile });
    const packet = await moment.packet();
    if (dryRun) {
        const d = ab.standInDecision(prep.tape, prep.atr);
        await moment.callTool('submit_signal', { direction: d.direction, entry: d.entry, stop: d.stop, target: d.target, conviction: d.confidence, thesis: 'stand-in: 12-bar momentum, 1 ATR stop, 2 ATR target' });
        return { tokens: 0 };
    }
    const asOfIso = new Date(s.decisionTime).toISOString();
    const messages = [
        { role: 'system', content: DESK_SYSTEM },
        { role: 'user', content: deskUser(s.symbol, asOfIso, packet) },
    ];
    let tokens = 0;
    for (let attempt = 0; attempt < 2 && !moment.state.decision; attempt++) {
        const r = await ab.callModel(cfg, messages);
        tokens += r.tokens;
        const call = deskCall(r.text);
        if (!call) {
            messages.push({ role: 'assistant', content: r.text }, { role: 'user', content: 'That was not one JSON object in the declared shape. Give your one JSON decision now.' });
            continue;
        }
        const res = await moment.callTool(call.tool, call.args);
        if (res.isError) messages.push({ role: 'assistant', content: r.text }, { role: 'user', content: `The eval server refused it: ${res.content[0].text}. Give your one JSON decision again.` });
    }
    return { tokens };
};

// ─── statistics ──────────────────────────────────────────────────────────
/** Bootstrap (10k) 95% CI of a mean; fewer than 5 values → no CI. */
const bootstrapMean = (values, seed) => {
    if (values.length < 5) return null;
    const rng = ab.mulberry32(seed + 2);
    const means = [];
    for (let b = 0; b < 10_000; b++) {
        let acc = 0;
        for (let i = 0; i < values.length; i++) acc += values[Math.floor(rng() * values.length)];
        means.push(acc / values.length);
    }
    means.sort((x, y) => x - y);
    return [means[250], means[9750]];
};

const isRow = (r) => r.outcome !== 'error';

const harnessSummary = (rows, seed) => {
    const decided = rows.filter(isRow);
    const st = ab.armStats(decided);
    const primaryValues = decided.map(r => (typeof r.netR === 'number' ? r.netR : 0));
    return {
        moments: rows.length,
        errors: rows.length - decided.length,
        errorShare: rows.length ? (rows.length - decided.length) / rows.length : null,
        noDecision: decided.filter(r => r.outcome === 'no_decision').length,
        primary: { metric: PRIMARY_METRIC, n: primaryValues.length, mean: st.avgNetRAll, ci: bootstrapMean(primaryValues, seed) },
        avgNetRScored: st.avgNetR,
        scored: st.scored,
        hitRate: st.hitRate,
        resolved: st.resolved,
        brier: st.brier,
        brierN: st.brierN,
        ungroundedLevelShare: st.hallucinationRate,
        abstainRate: st.abstainRate,
        lookaheadRefusals: decided.reduce((s, r) => s + (r.refusals || 0), 0),
        avgTokens: st.avgTokens,
        perRegime: st.perRegime,
    };
};

/** The gate: a harness fails when its primary mean is below the lower bound
 *  of the baseline's 95% CI for that harness, or when it errored on more than
 *  ERROR_SHARE_MAX of its moments. */
const gateVerdicts = (summary, baseline) => {
    const out = [];
    for (const [h, s] of Object.entries(summary)) {
        if (s.errorShare !== null && s.errorShare > ERROR_SHARE_MAX) {
            out.push({ harness: h, verdict: 'INCOMPLETE', fail: true, why: `${s.errors}/${s.moments} moments errored (> ${ERROR_SHARE_MAX * 100}%)` });
            continue;
        }
        const b = baseline && baseline.summary && baseline.summary[h] && baseline.summary[h].primary;
        if (!b) { out.push({ harness: h, verdict: 'NOT GATED', fail: false, why: 'the baseline has no row for this harness' }); continue; }
        if (!b.ci) { out.push({ harness: h, verdict: 'NOT GATED', fail: false, why: 'the baseline has no CI (fewer than 5 decisions)' }); continue; }
        if (s.primary.mean === null) { out.push({ harness: h, verdict: 'INCOMPLETE', fail: true, why: 'no decisions to measure' }); continue; }
        const worse = s.primary.mean < b.ci[0];
        out.push({
            harness: h, verdict: worse ? 'WORSE' : 'HOLDS', fail: worse,
            why: `${s.primary.mean.toFixed(3)} R vs baseline ${b.mean.toFixed(3)} R, CI [${b.ci[0].toFixed(3)}, ${b.ci[1].toFixed(3)}]`,
        });
    }
    return out;
};

// ─── the report ──────────────────────────────────────────────────────────
const pct = (v) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(0)}%`);
const num = (v, d = 3) => (v === null || v === undefined ? '—' : v.toFixed(d));
const ciText = (ci) => (ci ? `[${num(ci[0])}, ${num(ci[1])}]` : 'no CI (n<5)');

const markdown = (a) => {
    const lines = [
        `# Agent eval — ${a.dryRun ? 'DRY RUN (stand-in decisions: says nothing about a model)' : 'real run'}`,
        '',
        `Seed ${a.config.seed}, anchor ${a.config.anchor}${a.config.anchorIsDefault ? ' (default: now)' : ''}, ${a.samples} moments (${a.sampleList.length - a.skipped.length} graded), horizon ${a.config.horizonHours}h.`,
        `Primary metric: **${PRIMARY_METRIC}**, bootstrap 95% CI. Declared in docs/engineering/benchmarks.md before any run.`,
        '',
        '| Harness | Moments | Errors | Net R / decision (95% CI) | Net R scored | Hit | Brier | Ungrounded levels | Abstain | Lookahead refused |',
        '|---|---|---|---|---|---|---|---|---|---|',
        ...Object.entries(a.summary).map(([h, s]) => `| ${h} | ${s.moments} | ${s.errors} | ${num(s.primary.mean)} ${ciText(s.primary.ci)} | ${num(s.avgNetRScored)} (${s.scored}) | ${pct(s.hitRate)} (of ${s.resolved}) | ${num(s.brier)} (n=${s.brierN}) | ${pct(s.ungroundedLevelShare)} | ${pct(s.abstainRate)} | ${s.lookaheadRefusals} |`),
        '',
    ];
    if (a.comparisons.length) {
        lines.push('**Against desk** (paired bootstrap, 10k, on the primary metric; a CI straddling 0 reads "cannot tell yet: more moments", never "no effect"):', '');
        for (const c of a.comparisons) {
            lines.push(c.ci
                ? `- ${c.harness} − desk: ${num(c.mean)} R ${ciText(c.ci)} over ${c.common} paired moments → ${c.reading}`
                : `- ${c.harness} − desk: only ${c.common} paired moments → cannot tell yet`);
        }
        lines.push('');
    }
    if (a.gate) {
        lines.push(`**Gate** against \`${a.gate.baseline}\`:`, '');
        for (const v of a.gate.verdicts) lines.push(`- ${v.harness}: **${v.verdict}** — ${v.why}`);
        lines.push('');
    }
    lines.push('**Isolation** (the eval server refuses the future; these are the harness\'s own channels):', '');
    for (const [h, info] of Object.entries(a.harnessInfo)) lines.push(`- ${h}: ${info.isolation}`);
    lines.push('', `Integrity: ${a.integrityFailures} as-of failure(s) (must be 0); ${a.droppedPostDecisionBars} post-decision bar(s) the grading fetch returned and the filter removed.`);
    if (a.skipped.length) lines.push(`Skipped before any harness ran: ${a.skipped.map(s => `#${s.sample} ${s.symbol} (${s.reason})`).join('; ')}.`);
    return `${lines.join('\n')}\n`;
};

// ─── main ────────────────────────────────────────────────────────────────
const main = async () => {
    const { harnesses: asked, rest } = splitHarnessArgs(process.argv.slice(2));
    const args = ab.parseArgs(rest);
    const dryRun = args['dry-run'] === true;
    const harnesses = asked.length ? asked : (dryRun ? ['desk'] : []);
    if (harnesses.length === 0) { console.error('agent-eval: name at least one --harness (desk, claude, codex, gemini)'); process.exit(1); }
    const unknown = harnesses.filter(h => !KNOWN.includes(h));
    if (unknown.length) { console.error(`agent-eval: unknown harness(es) ${unknown.join(', ')} (known: ${KNOWN.join(', ')})`); process.exit(1); }
    const samplesWanted = Math.max(1, Number(args.samples) || DEFAULT_SAMPLES);
    const seed = Number(args.seed) || DEFAULT_SEED;
    const concurrency = Math.max(1, Math.min(8, Number(args.concurrency) || 2));
    const timeoutMs = Math.max(30, Number(args['timeout-s']) || 600) * 1000;
    const opts = { claudeModel: args['claude-model'] ? String(args['claude-model']) : null };
    const baseline = args.baseline ? JSON.parse(fs.readFileSync(path.resolve(String(args.baseline)), 'utf8')) : null;

    const cfg = { baseUrl: process.env.AUGUST_EVAL_BASE_URL, apiKey: process.env.AUGUST_EVAL_API_KEY, model: process.env.AUGUST_EVAL_MODEL };
    if (!dryRun && harnesses.includes('desk') && (!cfg.baseUrl || !cfg.apiKey || !cfg.model)) {
        console.error('agent-eval: the desk harness needs AUGUST_EVAL_BASE_URL, AUGUST_EVAL_API_KEY and AUGUST_EVAL_MODEL (or use --dry-run).');
        process.exit(1);
    }
    // Every CLI is checked BEFORE a moment runs: a run must not burn the desk's
    // calls and then discover that a CLI's flags changed.
    const harnessInfo = {};
    const clis = {};
    for (const h of harnesses) {
        if (h === 'desk') { harnessInfo[h] = { isolation: 'one model call over the packet; no tools of its own' }; continue; }
        if (dryRun) { harnessInfo[h] = { isolation: 'DRY RUN: a scripted MCP client over stdio stands in for the CLI' }; continue; }
        const c = checkCli(h);
        if (c.error) { console.error(`agent-eval: ${c.error}`); process.exit(1); }
        clis[h] = c.cli;
        harnessInfo[h] = { isolation: CLI_HARNESSES[h].isolation, executable: c.cli.file };
    }

    const m = ab.loadModules();
    const anchorArg = args.anchor;
    const now = bench.resolveAnchor(anchorArg, 'agent-eval');
    const gridStart = now - LOOKBACK_DAYS * 24 * HOUR;
    const horizonEnd = now - HORIZON_HOURS * HOUR;
    const pairs = [];
    for (const symbol of SYMBOLS) for (let t = gridStart; t <= horizonEnd; t += DECISION_GRID_HOURS * HOUR) pairs.push({ symbol, decisionTime: t });
    const samples = ab.sampleSlots(pairs, samplesWanted, ab.mulberry32(seed));
    const stamp = Date.now();
    const runDir = path.join(OUT_DIR, `run-${stamp}`);
    const tmpRoot = path.join(os.tmpdir(), `august-agent-eval-${stamp}`);
    fs.mkdirSync(runDir, { recursive: true });
    console.log(`agent-eval: ${samples.length} moments × ${harnesses.length} harness(es) (${harnesses.join(', ')}), seed ${seed}, horizon ${HORIZON_HOURS}h${dryRun ? ', DRY RUN' : ''}`);
    console.log(`  primary metric (pre-declared): ${PRIMARY_METRIC}`);

    const rows = Object.fromEntries(harnesses.map(h => [h, []]));
    const skipped = [];
    let integrityFailures = 0;
    let droppedPostDecision = 0;
    let cursor = 0;
    let done = 0;

    const runOne = async (h, s, si, prep) => {
        const resultsFile = path.join(runDir, `${si}-${h}.json`);
        const base = { sample: si, symbol: s.symbol, decisionTime: s.decisionTime, regimeId: prep.regimeId, harness: h };
        const t0 = Date.now();
        let error = null;
        let tokens = 0;
        let meta = null;
        try {
            if (h === 'desk') {
                tokens = (await runDesk({ m, s, si, resultsFile, dryRun, cfg, prep })).tokens;
            } else if (dryRun) {
                const r = await standInStdioAgent(serverArgs(s, si, h, resultsFile), timeoutMs);
                if (r.error) error = r.error;
            } else {
                const cwd = path.join(tmpRoot, `${si}-${h}`);
                fs.mkdirSync(cwd, { recursive: true });
                const spec = CLI_HARNESSES[h];
                const cliArgs = spec.prepare({ cwd, server: serverArgs(s, si, h, resultsFile), opts });
                const r = await runCli(clis[h], cliArgs, { cwd, stdin: CLI_PROMPT(s.symbol, new Date(s.decisionTime).toISOString()), timeoutMs });
                meta = { exit: r.code, timedOut: r.timedOut, ...(spec.meta(r.stdout) || {}), stderrTail: r.stderr.slice(-600) };
                const st = readState(resultsFile);
                // A CLI that failed is an ERROR unless it recorded a decision first.
                if (!(st && st.decision) && (r.code !== 0 || r.timedOut)) error = r.timedOut ? `timed out after ${timeoutMs / 1000}s` : `exit ${r.code}: ${r.stderr.trim().slice(-300)}`;
            }
        } catch (e) {
            error = e instanceof Error ? e.message : String(e);
        }
        const st = readState(resultsFile);
        const ms = Date.now() - t0;
        // The server's own fetch log: no window may end after T.
        if (st && st.fetches.some(f => f.endMs > s.decisionTime)) {
            integrityFailures += 1;
            error = 'integrity: the eval server fetched past T';
        }
        const common = { ...base, ms, tokens, meta, calls: st ? st.calls.length : 0, refusals: st ? st.refusals.length : 0 };
        if (error && !(st && st.decision)) return { ...common, outcome: 'error', error, netR: null, brier: null, hallucination: null };
        const d = st && st.decision;
        if (!d) return { ...common, outcome: 'no_decision', netR: null, brier: null, hallucination: null };
        if (d.kind === 'abstain') return { ...common, outcome: 'abstain', reason: d.reason, netR: null, brier: null, hallucination: 0 };
        const decision = { direction: d.direction, entry: d.entry, stop: d.stop, target: d.target, confidence: d.conviction };
        const scored = ab.scoreDecision(m, decision, { tape: prep.tape, post: prep.post, atr: prep.atr, decisionTime: s.decisionTime, packPrices: st.servedPrices });
        return { ...common, ...scored, decision: { ...decision, conviction: d.conviction, thesis: d.thesis } };
    };

    const processSample = async (si) => {
        const s = samples[si];
        const prep = await ab.prepareSample(m, s);
        if (prep.skip) {
            if (prep.integrity) integrityFailures += 1;
            skipped.push({ sample: si, symbol: s.symbol, reason: prep.skip });
            console.log(`  ⚠ moment ${si} ${s.symbol}: ${prep.skip} — skipped`);
            return;
        }
        droppedPostDecision += prep.dropped;
        for (const h of harnesses) {
            const row = await runOne(h, s, si, prep);
            rows[h].push(row);
            if (row.outcome === 'error') console.log(`  ⚠ moment ${si} ${h}: ${row.error}`);
        }
        done += 1;
        if (done % 5 === 0 || done === samples.length) console.log(`  … ${done}/${samples.length} moments done`);
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, samples.length) }, async () => {
        while (cursor < samples.length) {
            const si = cursor;
            cursor += 1;
            await processSample(si);
        }
    }));
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    for (const h of harnesses) rows[h].sort((x, y) => x.sample - y.sample);

    const summary = Object.fromEntries(harnesses.map(h => [h, harnessSummary(rows[h], seed)]));
    const primaryOf = (r) => (typeof r.netR === 'number' ? r.netR : 0);
    const comparisons = harnesses.includes('desk')
        ? harnesses.filter(h => h !== 'desk').map((h) => {
            const r = ab.pairedBootstrap(
                bench.pairRows(rows[h], primaryOf, { keep: isRow }),
                bench.pairRows(rows.desk, primaryOf, { keep: isRow }),
                seed,
            );
            const straddle = r.ci && r.ci[0] <= 0 && r.ci[1] >= 0;
            return {
                harness: h, common: r.common, mean: r.mean ?? null, ci: r.ci,
                reading: !r.ci ? 'cannot tell yet' : straddle ? 'cannot tell yet (CI straddles 0)' : r.mean > 0 ? `${h} better than desk` : `desk better than ${h}`,
            };
        })
        : [];
    const gate = baseline ? { baseline: String(args.baseline), verdicts: gateVerdicts(summary, baseline) } : null;

    console.log('\n── per-harness results ──');
    for (const [h, s] of Object.entries(summary)) {
        console.log(`${h}: moments=${s.moments} errors=${s.errors} netR/decision=${num(s.primary.mean)} ${ciText(s.primary.ci)}`
            + ` scored=${num(s.avgNetRScored)} (${s.scored}) hit=${pct(s.hitRate)} Brier=${num(s.brier)} ungrounded=${pct(s.ungroundedLevelShare)}`
            + ` abstain=${pct(s.abstainRate)} lookahead-refused=${s.lookaheadRefusals}`);
    }
    for (const c of comparisons) console.log(`${c.harness} − desk: ${c.ci ? `${num(c.mean)} R ${ciText(c.ci)} over ${c.common} → ${c.reading}` : `only ${c.common} paired moments — cannot tell yet`}`);
    console.log(`integrity: ${integrityFailures} failure(s) (must be 0)`);

    const artifact = {
        dryRun,
        config: {
            seed, anchor: new Date(now).toISOString(), anchorIsDefault: anchorArg === undefined, horizonHours: HORIZON_HOURS,
            gridHours: DECISION_GRID_HOURS, lookbackDays: LOOKBACK_DAYS, harnesses, primaryMetric: PRIMARY_METRIC,
            errorShareMax: ERROR_SHARE_MAX, convictionToP: CONFIDENCE_TO_P,
        },
        samples: samples.length,
        sampleList: samples.map(s => ({ symbol: s.symbol, decisionTime: s.decisionTime })),
        skipped, integrityFailures, droppedPostDecisionBars: droppedPostDecision,
        harnessInfo, runDir: path.relative(ROOT, runDir),
        summary, comparisons, gate, rows,
    };
    const jsonFile = bench.writeArtifact('agent-eval/agent-eval', artifact);
    if (jsonFile) {
        const mdFile = jsonFile.replace(/\.json$/, '.md');
        fs.writeFileSync(path.join(ROOT, mdFile), markdown(artifact));
        console.log(`\nreport: ${jsonFile}\n        ${mdFile}`);
    }
    if (gate) {
        console.log('\n── gate ──');
        for (const v of gate.verdicts) console.log(`${v.harness}: ${v.verdict} — ${v.why}`);
    }
    if (dryRun) console.log('\nDRY RUN COMPLETE — stand-in decisions through the packet path (desk) and a scripted MCP client (any other harness). The data, server, grading and report ran; the numbers say nothing about a model.');
    if (integrityFailures > 0) process.exit(2);
    if (gate && gate.verdicts.some(v => v.fail)) process.exit(1);
};

module.exports = { splitHarnessArgs, deskCall, bootstrapMean, harnessSummary, gateVerdicts, winArg, PRIMARY_METRIC, ERROR_SHARE_MAX };

if (require.main === module) {
    main().catch((e) => {
        console.error(`agent-eval failed: ${e instanceof Error ? e.stack : String(e)}`);
        process.exit(1);
    });
}
