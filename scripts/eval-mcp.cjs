#!/usr/bin/env node
/**
 * eval-mcp — an MCP stdio server that only knows the past (`npm run bench:agents`
 * starts one per moment; see scripts/agent-eval.cjs).
 *
 * It is started with ONE moment: a symbol and an as-of time T. Every tool it
 * serves is computed from bars that CLOSED at or before T, through the same
 * as-of path the ablation grades on (`scripts/ablation.cjs` › `asOfCandles`)
 * and the same cores the desk's tools run (regime, levels, vwap, volume
 * profile, trade math, session convention — bundled by `loadModules`, never
 * re-derived here). Nothing after T exists for the agent:
 *
 *   - any argument that names a time (end_time, as_of, until, to, …) later
 *     than T, or a time it cannot read, is REFUSED, and the refusal is logged;
 *   - every fetch window ends at or before T, and the closed-bar filter drops
 *     whatever bar a fetcher returns past it; a bar that closes after T and
 *     still reaches a tool is an integrity error, not data;
 *   - the post-T tape the resolver grades on is never loaded in this process.
 *
 * TOOLS
 *   eval_moment     the moment: symbol, T, session at T, the rules
 *   get_tape        closed OHLCV bars up to T (interval, bars ≤ 500, end_time ≤ T)
 *   get_indicators  ATR, regime, VWAP, volume profile on one interval
 *   get_levels      prior day/week/month, session and round-number levels
 *   trade_math      gross and net R, costs, stop checks for a bracket
 *   submit_signal   the decision: direction, entry, stop, target, conviction 1-4, thesis
 *   abstain         the decision not to trade, with a reason
 * One decision per moment: after submit_signal or abstain, a second decision is
 * refused (data tools still answer).
 *
 * RESULTS FILE. After every call the server rewrites one JSON file: the moment,
 * every call (and whether it was refused), every fetch window it read, every
 * price it printed (the grounding reference) and the decision. The runner grades
 * the decision with the real resolver; this server never sees an outcome.
 *
 * USAGE (normally the runner writes this into the harness's MCP config)
 *   node scripts/eval-mcp.cjs --symbol BTCUSDT --as-of 2026-12-01T08:00:00Z \
 *     --results .probe-artifacts/agent-eval/run-x/0-claude.json [--harness claude] [--moment-id 0]
 *   The same values are read from AUGUST_EVAL_SYMBOL, AUGUST_EVAL_AS_OF,
 *   AUGUST_EVAL_RESULTS, AUGUST_EVAL_HARNESS and AUGUST_EVAL_MOMENT_ID.
 *   `--fixture <file>` (AUGUST_EVAL_FIXTURE) serves candles from a JSON file
 *   (`{ "1h": [kline…], … }`) instead of the exchange, with the tape cache off;
 *   it exists for the no-lookahead test (tests/agentEval.test.ts), and the
 *   fixture fetcher deliberately returns bars past the window it was asked for.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const ab = require('./ablation.cjs');

const { HORIZON_HOURS, INTERVAL_MS } = ab;
const INTERVALS = Object.keys(INTERVAL_MS);
const MAX_BARS = 500;
const DEFAULT_BARS = 100;
const INDICATOR_BARS = 150;
const LEVEL_BARS = 36 * 24; // prior month + the 100-bar ATR, on 1h
const THESIS_MAX = 4000;
const SERVER = { name: 'eval', version: '1.0.0' };
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];

/** An argument that NAMES a time. Every such argument is checked against T,
 *  whatever tool it is passed to and whether or not the schema declares it. */
const TIME_KEY = /(time|date|as_?of|until|since|^from$|^to$|^end|^start)/i;

/** ms from an ISO string, epoch ms, or epoch seconds; NaN when unreadable. */
const parseTime = (v) => {
    if (typeof v === 'number' || (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()))) {
        const n = Number(v);
        if (!Number.isFinite(n)) return NaN;
        return n < 1e12 ? n * 1000 : n;
    }
    if (typeof v === 'string' && v.trim()) return Date.parse(v);
    return NaN;
};

/** The time-naming arguments that reach past T (or cannot be read). */
const futureArgs = (args, asOf) => {
    const bad = [];
    for (const [k, v] of Object.entries(args || {})) {
        if (!TIME_KEY.test(k)) continue;
        const t = parseTime(v);
        if (!Number.isFinite(t)) bad.push(`${k}=${JSON.stringify(v)} (not a readable time)`);
        else if (t > asOf) bad.push(`${k}=${new Date(t).toISOString()} (after T)`);
    }
    return bad;
};

const RULES = [
    'You are deciding at T. Nothing after T exists: every tool reads bars that closed at or before T, and any request for a later time is refused.',
    `Your bracket is graded on the ${HORIZON_HOURS} hours after T by the desk's resolver (stop first on an ambiguous bar, round-trip costs in R). An entry that never fills scores 0R.`,
    'Abstaining is a decision and scores 0R. Prices you state that match nothing these tools printed count as ungrounded.',
    'Make exactly ONE decision: submit_signal or abstain. A second decision is refused.',
];

const timeSchema = { type: 'string', description: 'ISO time or epoch ms, at or before T. Later times are refused.' };
const TOOLS = [
    {
        name: 'eval_moment',
        description: 'The moment you are deciding at: symbol, the as-of time T, the session at T, and the rules. Call this first.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'get_tape',
        description: `Closed OHLCV bars (Binance USDT-M perp) ending at or before T. Intervals: ${INTERVALS.join(', ')}. At most ${MAX_BARS} bars.`,
        inputSchema: {
            type: 'object',
            properties: {
                interval: { type: 'string', enum: INTERVALS, description: 'Bar interval (default 1h).' },
                bars: { type: 'number', description: `How many closed bars (1–${MAX_BARS}, default ${DEFAULT_BARS}).` },
                end_time: timeSchema,
            },
            additionalProperties: false,
        },
    },
    {
        name: 'get_indicators',
        description: 'ATR(14), the regime read (direction, ADX, efficiency, volatility), the 24-bar VWAP and the 48-bar volume profile (POC, value area) on one interval, from bars closed at or before T.',
        inputSchema: {
            type: 'object',
            properties: { interval: { type: 'string', enum: INTERVALS, description: 'Bar interval (default 1h).' } },
            additionalProperties: false,
        },
    },
    {
        name: 'get_levels',
        description: 'The levels a trader quotes, as of T: prior UTC day/week/month high and low, Asia/London/New York session highs and lows, and nearby round numbers, each with its ATR distance and touch count.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'trade_math',
        description: 'The arithmetic of a bracket: gross R:R, round-trip cost in R, net reward, break-even win rate, and stop checks (wide stop, stop inside noise). It does not judge the trade.',
        inputSchema: {
            type: 'object',
            properties: {
                direction: { type: 'string', enum: ['long', 'short'] },
                entry: { type: 'number' }, stop: { type: 'number' }, target: { type: 'number' },
            },
            required: ['direction', 'entry', 'stop', 'target'],
            additionalProperties: false,
        },
    },
    {
        name: 'submit_signal',
        description: 'Your decision: a bracket graded on the hours after T. conviction is your probability of target before stop: 1 low (~25%), 2 (~50%), 3 (~70%), 4 high (~85%).',
        inputSchema: {
            type: 'object',
            properties: {
                direction: { type: 'string', enum: ['long', 'short'] },
                entry: { type: 'number', description: 'Absolute entry price.' },
                stop: { type: 'number', description: 'Absolute stop price (below entry for a long, above for a short).' },
                target: { type: 'number', description: 'Absolute target price (above entry for a long, below for a short).' },
                conviction: { type: 'integer', minimum: 1, maximum: 4 },
                thesis: { type: 'string', description: 'Why, in a few sentences, citing the numbers you used.' },
            },
            required: ['direction', 'entry', 'stop', 'target', 'conviction', 'thesis'],
            additionalProperties: false,
        },
    },
    {
        name: 'abstain',
        description: 'Your decision not to trade this moment, with the reason. Scores 0R.',
        inputSchema: {
            type: 'object',
            properties: { reason: { type: 'string' } },
            required: ['reason'],
            additionalProperties: false,
        },
    },
];

const text = (t, isError = false) => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t) }], isError });
const r4 = (v) => (Number.isFinite(v) ? Number(v.toPrecision(8)) : null);
const iso = (ms) => new Date(ms).toISOString();
const positive = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

class Refused extends Error {}

/** A bracket's shape: refused, never repaired. Returns the reason or null. */
const bracketProblem = ({ direction, entry, stop, target }) => {
    if (direction !== 'long' && direction !== 'short') return 'direction must be "long" or "short"';
    if (![entry, stop, target].every(positive)) return 'entry, stop and target must be positive prices';
    if (direction === 'long' && !(stop < entry && entry < target)) return 'a long needs stop < entry < target';
    if (direction === 'short' && !(target < entry && entry < stop)) return 'a short needs target < entry < stop';
    return null;
};

/**
 * One moment. `m` is `ablation.loadModules()`, `md` the candle fetcher
 * (`m.md`, or a fixture). Returns `callTool(name, args)` (the MCP result),
 * `packet()` (the desk's same data as one text block) and the live `state`.
 */
const createMoment = ({ m, md, symbol, asOf, harness = null, momentId = null, resultsFile = null }) => {
    if (!symbol || !Number.isFinite(asOf)) throw new Error('a moment needs a symbol and an as-of time');
    const state = {
        version: 1,
        moment: { id: momentId, symbol, asOf, asOfIso: iso(asOf), horizonHours: HORIZON_HOURS },
        harness,
        startedAt: Date.now(),
        calls: [],
        refusals: [],
        fetches: [],
        servedPrices: [],
        decision: null,
    };
    const served = new Set();
    const serve = (...prices) => {
        for (const p of prices) if (positive(p)) served.add(ab.fmtPx(p));
    };

    const persist = () => {
        state.servedPrices = [...served];
        if (!resultsFile) return;
        const tmp = `${resultsFile}.${process.pid}.tmp`;
        fs.mkdirSync(path.dirname(resultsFile), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(state));
        fs.renameSync(tmp, resultsFile);
    };

    // Defense in depth: even a cache miss cannot ask the fetcher past T.
    const guardedMd = {
        fetchFuturesOHLCVFromTime: async (sym, interval, startMs, endMs) => {
            if (!(endMs <= asOf)) throw new Refused(`a fetch window ending ${iso(endMs)} reaches past T`);
            return md.fetchFuturesOHLCVFromTime(sym, interval, startMs, endMs);
        },
    };

    /** Closed bars on `interval` ending at or before `endMs` (≤ T). */
    const closed = async (interval, bars, endMs = asOf) => {
        if (!INTERVAL_MS[interval]) throw new Refused(`interval must be one of ${INTERVALS.join(', ')}`);
        if (!(endMs <= asOf)) throw new Refused(`end ${iso(endMs)} is after T`);
        state.fetches.push({ interval, bars, endMs });
        const { tape } = await ab.asOfCandles(guardedMd, symbol, interval, endMs, bars);
        const step = INTERVAL_MS[interval];
        // The filter is the contract; this proves it on every read.
        if (tape.some(c => c.time + step > asOf)) throw new Error('integrity: a bar closing after T reached a tool — nothing served');
        return tape.slice(-bars);
    };

    const atrOf = (tape) => {
        const s = m.regime.atrSeries(tape, 14);
        return s.length ? s[s.length - 1] : null;
    };

    const handlers = {
        eval_moment: async () => ({
            symbol,
            as_of: iso(asOf),
            as_of_ms: asOf,
            session_at_as_of: m.sc.sessionOfMs(asOf),
            horizon_hours: HORIZON_HOURS,
            intervals: INTERVALS,
            max_bars: MAX_BARS,
            decided: state.decision !== null,
            rules: RULES,
        }),

        get_tape: async (args) => {
            const interval = args.interval === undefined ? '1h' : String(args.interval);
            const bars = args.bars === undefined ? DEFAULT_BARS : Number(args.bars);
            if (!Number.isInteger(bars) || bars < 1 || bars > MAX_BARS) throw new Refused(`bars must be an integer 1–${MAX_BARS}`);
            const endMs = args.end_time === undefined ? asOf : parseTime(args.end_time);
            const tape = await closed(interval, bars, endMs);
            if (tape.length === 0) return { symbol, interval, bars: 0, note: 'no closed bars in that window' };
            for (const c of tape) serve(c.open, c.high, c.low, c.close);
            const step = INTERVAL_MS[interval];
            return {
                symbol, interval, bars: tape.length,
                first_open: iso(tape[0].time), last_close: iso(tape[tape.length - 1].time + step),
                columns: ['open_time', 'open', 'high', 'low', 'close', 'volume'],
                rows: tape.map(c => [iso(c.time), ab.fmtPx(c.open), ab.fmtPx(c.high), ab.fmtPx(c.low), ab.fmtPx(c.close), Math.round(c.volume)]),
            };
        },

        get_indicators: async (args) => {
            const interval = args.interval === undefined ? '1h' : String(args.interval);
            const tape = await closed(interval, INDICATOR_BARS);
            if (tape.length < 30) throw new Refused(`only ${tape.length} closed bars on ${interval} — too thin to read`);
            const last = tape[tape.length - 1].close;
            const atr = atrOf(tape);
            const reg = m.regime.regimeRead(tape);
            const vw = m.vwap.computeVwap(tape.slice(-24));
            const pos = vw ? m.vwap.vwapPosition(vw, tape.slice(-24), last) : null;
            const prof = m.profile.buildVolumeProfile(tape.slice(-48), { bins: 24 });
            serve(last);
            if (vw) serve(vw.vwap);
            if (prof) serve(prof.poc, prof.valueAreaLow, prof.valueAreaHigh);
            const back = tape[Math.max(0, tape.length - 13)].close;
            return {
                symbol, interval, bars_read: tape.length, last_close: ab.fmtPx(last),
                atr14: r4(atr), atr14_pct: atr ? r4((atr / last) * 100) : null,
                change_12_bars_pct: r4(((last - back) / back) * 100),
                regime: reg ? {
                    direction: reg.direction, adx: reg.directionStrength, efficiency: reg.efficiency, dwell_bars: reg.dwell,
                    volatility: reg.volatility, atr_percentile: reg.atrPercentile, regime_id: reg.regimeId,
                } : null,
                vwap_24_bars: vw ? { vwap: ab.fmtPx(vw.vwap), side: pos?.side ?? null, read: pos?.verdict ?? null, distance_atr: atr ? r4(Math.abs(last - vw.vwap) / atr) : null } : null,
                volume_profile_48_bars: prof ? {
                    poc: ab.fmtPx(prof.poc), value_area_low: ab.fmtPx(prof.valueAreaLow), value_area_high: ab.fmtPx(prof.valueAreaHigh),
                    price_vs_value: m.profile.pricePositionVsValue(prof, last),
                } : null,
            };
        },

        // The composition of `src/services/analysis/marketTools.ts` ›
        // `buildSessionLevels` (session rows first, then prior periods, then
        // round numbers, deduped at 0.15 ATR), on bars closed at or before T.
        get_levels: async () => {
            const tape = await closed('1h', LEVEL_BARS);
            if (tape.length < 30) throw new Refused(`only ${tape.length} closed 1h bars — too thin to read levels`);
            const last = tape[tape.length - 1].close;
            const atr = atrOf(tape.slice(-100));
            const tolerance = atr && atr > 0 ? 0.15 * atr : last * 0.0015;
            const periods = Object.values(m.sc.previousPeriods(asOf)).map(range => ({
                range, candles: tape.filter(c => c.time >= range.startMs && c.time < range.endMs),
            }));
            const rows = m.levels.dedupeLevels([
                ...m.levels.sessionLevelRows(tape, asOf, last, atr, tolerance),
                ...m.levels.priorPeriodLevels(periods, last, atr, tolerance, tape),
                ...m.levels.roundNumberRows(last, atr, tolerance, tape, 2),
            ], tolerance);
            serve(last, ...rows.map(r => r.price));
            return {
                symbol, reference: ab.fmtPx(last), atr14_1h: r4(atr), tolerance: r4(tolerance),
                rows: rows.map(r => ({ label: r.label, price: r.price, distance_atr: r.distanceAtr, touches: r.touches, side: r.side })),
                windows_used: periods.filter(p => p.candles.length > 0).map(p => p.range.label),
            };
        },

        trade_math: async (args) => {
            const b = { direction: args.direction, entry: Number(args.entry), stop: Number(args.stop), target: Number(args.target) };
            const problem = bracketProblem(b);
            if (problem) throw new Refused(problem);
            const tape = await closed('1h', 100);
            const r = m.tm.computeTradeMath({
                direction: b.direction === 'long' ? 'Long' : 'Short', entry: b.entry, stopLoss: b.stop, takeProfits: [b.target],
            }, tape);
            if (!r) throw new Refused('trade math could not read that bracket');
            return { direction: b.direction, gross: r.gross, costs: r.costs, checks: r.checks, atr14_1h: r4(r.atr) };
        },

        submit_signal: async (args) => {
            if (state.decision) throw new Refused(`already decided (${state.decision.kind}) — one decision per moment`);
            const d = {
                direction: args.direction, entry: Number(args.entry), stop: Number(args.stop), target: Number(args.target),
                conviction: Number(args.conviction), thesis: typeof args.thesis === 'string' ? args.thesis.trim() : '',
            };
            const problem = bracketProblem(d);
            if (problem) throw new Refused(problem);
            // The conviction rubric is refused, never clamped.
            if (![1, 2, 3, 4].includes(d.conviction)) throw new Refused('conviction must be an integer 1–4');
            if (!d.thesis) throw new Refused('a thesis is required');
            state.decision = { kind: 'signal', ...d, thesis: d.thesis.slice(0, THESIS_MAX), at: Date.now() };
            return { recorded: true, decision: 'signal', note: 'The moment is closed. It will be graded on the hours after T.' };
        },

        abstain: async (args) => {
            if (state.decision) throw new Refused(`already decided (${state.decision.kind}) — one decision per moment`);
            const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
            if (!reason) throw new Refused('a reason is required');
            state.decision = { kind: 'abstain', reason: reason.slice(0, THESIS_MAX), at: Date.now() };
            return { recorded: true, decision: 'abstain' };
        },
    };

    const callTool = async (name, rawArgs) => {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
        const entry = { tool: name, at: Date.now(), args: { ...args, ...(typeof args.thesis === 'string' ? { thesis: `${args.thesis.length} chars` } : {}) } };
        state.calls.push(entry);
        let result;
        try {
            if (!Object.prototype.hasOwnProperty.call(handlers, name)) throw new Refused(`unknown tool "${name}"`);
            const late = futureArgs(args, asOf);
            if (late.length) throw new Refused(`REFUSED — no data after T (${iso(asOf)}) exists here: ${late.join('; ')}`);
            result = text(await handlers[name](args));
            entry.ok = true;
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            entry.ok = false;
            if (e instanceof Refused) {
                entry.refused = true;
                if (/after T|past T/.test(msg)) state.refusals.push({ tool: name, at: entry.at, reason: msg });
            }
            result = text(e instanceof Refused ? msg : `error: ${msg}`, true);
        }
        persist();
        return result;
    };

    /** The desk's packet: the SAME tool outputs a CLI agent would read first,
     *  in one block (the desk's call is one turn, not a tool loop). */
    const packet = async () => {
        const parts = [];
        for (const [name, args] of [['eval_moment', {}], ['get_tape', { interval: '1h', bars: 48 }], ['get_indicators', { interval: '1h' }], ['get_levels', {}]]) {
            const r = await callTool(name, args);
            parts.push(`## ${name}${Object.keys(args).length ? ` ${JSON.stringify(args)}` : ''}${r.isError ? ' (failed)' : ''}\n${r.content[0].text}`);
        }
        return parts.join('\n\n');
    };

    persist();
    return { callTool, packet, state, tools: TOOLS };
};

/** A fetcher over a fixture file — it IGNORES the window end on purpose, so a
 *  test proves the closed-bar filter rather than a polite fetcher. */
const fixtureMd = (fixture) => ({
    fetchFuturesOHLCVFromTime: async (_symbol, interval, startMs) => (fixture[interval] || []).filter(c => c.time >= startMs),
});

/** The JSON-RPC loop over stdio. `ready` resolves to the moment. */
const serveStdio = (ready) => {
    const write = (msg) => { process.stdout.write(`${JSON.stringify(msg)}\n`); };
    const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
    const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
    const onMessage = async (msg) => {
        const { id, method, params } = msg;
        const isRequest = id !== undefined && id !== null;
        switch (method) {
            case 'initialize': {
                const asked = params && params.protocolVersion;
                return reply(id, {
                    protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: SERVER,
                    instructions: RULES.join('\n'),
                });
            }
            case 'ping': return reply(id, {});
            case 'tools/list': return reply(id, { tools: TOOLS });
            case 'tools/call': {
                const moment = await ready;
                return reply(id, await moment.callTool(String((params && params.name) || ''), params && params.arguments));
            }
            case 'resources/list': return reply(id, { resources: [] });
            case 'prompts/list': return reply(id, { prompts: [] });
            default:
                if (isRequest) return fail(id, -32601, `method not found: ${method}`);
                return undefined;
        }
    };
    let buffer = '';
    let inFlight = 0;
    let ended = false;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            let msg;
            try { msg = JSON.parse(line); } catch { fail(null, -32700, 'parse error'); continue; }
            inFlight += 1;
            void onMessage(msg).catch((e) => {
                if (msg && msg.id !== undefined) fail(msg.id, -32603, e && e.message ? e.message : String(e));
            }).finally(() => {
                inFlight -= 1;
                if (ended && inFlight === 0) process.exit(0);
            });
        }
    });
    process.stdin.on('end', () => {
        ended = true;
        if (inFlight === 0) process.exit(0);
    });
};

const main = () => {
    // stdout is the protocol channel: the bundled fetchers log, so every
    // console line goes to stderr before a module loads.
    for (const k of ['log', 'info', 'debug', 'warn']) {
        console[k] = (...a) => { process.stderr.write(`${a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`); };
    }
    const args = ab.parseArgs(process.argv.slice(2));
    const pick = (flag, env) => (args[flag] !== undefined ? String(args[flag]) : process.env[env]);
    const symbol = pick('symbol', 'AUGUST_EVAL_SYMBOL');
    const asOf = parseTime(pick('as-of', 'AUGUST_EVAL_AS_OF'));
    if (!symbol || !Number.isFinite(asOf)) {
        process.stderr.write('eval-mcp: needs --symbol and --as-of (or AUGUST_EVAL_SYMBOL / AUGUST_EVAL_AS_OF)\n');
        process.exit(2);
    }
    const fixture = pick('fixture', 'AUGUST_EVAL_FIXTURE');
    const ready = (async () => {
        const m = ab.loadModules();
        let md = m.md;
        if (fixture) {
            ab.setTapeCache(false); // a fixture must never land in the shared tape cache
            md = fixtureMd(JSON.parse(fs.readFileSync(fixture, 'utf8')));
        }
        return createMoment({
            m, md, symbol: symbol.toUpperCase(), asOf,
            harness: pick('harness', 'AUGUST_EVAL_HARNESS') || null,
            momentId: pick('moment-id', 'AUGUST_EVAL_MOMENT_ID') || null,
            resultsFile: pick('results', 'AUGUST_EVAL_RESULTS') ? path.resolve(pick('results', 'AUGUST_EVAL_RESULTS')) : null,
        });
    })();
    ready.catch((e) => {
        process.stderr.write(`eval-mcp: failed to start: ${e instanceof Error ? e.stack : String(e)}\n`);
        process.exit(1);
    });
    serveStdio(ready);
};

module.exports = { createMoment, fixtureMd, futureArgs, parseTime, bracketProblem, TOOLS, RULES, MAX_BARS };

if (require.main === module) main();
