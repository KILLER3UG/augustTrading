#!/usr/bin/env node
/**
 * ablation — the paired, seeded, tool-group ablation the tools-upgrade task
 * pre-declared (docs/plans/tools-upgrade.md §8), built to be RUN by the
 * owner: it needs a provider key the repo deliberately does not ship.
 *
 * THE THREE PRE-DECLARED COMPARISONS (declared before any run — no sweep):
 *   baseline  vs  +volume/auction pack      (comparison 1)
 *   baseline  vs  +regime/levels/trade-math pack   (comparison 2)
 *   volume    vs  regime                    (comparison 3)
 * A CI straddling zero reads as "cannot tell yet — larger N", never as "no
 * effect". No other comparison is reported, and any future sweep owes a
 * holdout slice untouched until one configuration wins.
 *
 * DESIGN
 *   - Samples: a seeded, time-blocked grid of (symbol, decision-time)
 *     points over the lookback; nothing about the sample depends on the arm.
 *   - AS-OF: every candle comes from a ranged fetch with endTime = the
 *     decision time; the closed-tape filter drops any bar that closes at/after
 *     the decision, and the run reports how many post-decision bars the fetch
 *     returned (evidence the filter ran, not a look-ahead detection).
 *   - Samples: every (symbol, decision-time) pair in the grid is a candidate;
 *     the seeded shuffle takes the first `perArm` of the combined pool, so the
 *     population is multi-symbol rather than filling one symbol first.
 *   - The tool arms receive a PRECOMPUTED CONTEXT PACK — the same cores the
 *     desk tools run, printed as text into the prompt (design rule 7's pack
 *     path; also the train/inference-parity shape). No live tool loop: the
 *     arms differ only in the pack block, so a score diff is the pack's
 *     effect, not loop variance.
 *   - Labels: the model's own entry/stop/target go through the REAL
 *     resolver (`signalResolver.resolveSignal`) over the POST-decision tape
 *     — stop-first on an unknowable bar, costs in R. Net R is the resolver's
 *     `outcomeR` (the same cost the card and journal charge). An abstain is
 *     recorded and scores 0 in the decision-inclusive mean.
 *   - Metrics per arm: n, abstain rate, hit rate, avg net R (resolved only),
 *     avg net R with every non-decision at 0, Brier (declared
 *     confidence→probability mapping), hallucinated-price rate (stated levels
 *     with no pack/source grounding), tokens per decision, and the per-regime
 *     breakdown (regime tagged from the as-of tape — the tag get_regime
 *     exists to provide).
 *   - Stats: paired bootstrap (10k resamples) over common samples for the
 *     mean net-R diff per comparison, 95% CI.
 *
 * USAGE
 *   Dry run (no provider, validates samples/packs/labels/integrity):
 *     node scripts/ablation.cjs --dry-run --samples 6
 *   Real run:
 *     AUGUST_EVAL_BASE_URL=https://api.x.com/v1 \
 *     AUGUST_EVAL_API_KEY=... AUGUST_EVAL_MODEL=... \
 *     node scripts/ablation.cjs --samples 40
 *   Reproduce an earlier run's exact population (the artifact records its
 *   anchor and sample list — same seed + same anchor = same samples):
 *     node scripts/ablation.cjs --samples 40 --seed <seed> --anchor <iso>
 *
 * SAMPLING RULES (read before editing)
 *   - Every processed sample yields ONE ROW PER ARM. A model failure or an
 *     abstain is a row in that arm and `continue`s to the next arm — never a
 *     `return`, which would censor the remaining arms for that sample.
 *   - A pack line must not hand the model a decision: no entry/stop/target
 *     bracket, no direction. trade_math prints COSTS only.
 *   - Skips (fetch loss, thin tape, integrity) are recorded in the artifact.
 *   - `--anchor` pins the grid's wall-clock anchor; without it the anchor is
 *     "now" and the artifact says so (anchorIsDefault).
 */
'use strict';

const os = require('os');
const path = require('path');
const fs = require('fs');
const bench = require('./bench-helpers.cjs');

const ROOT = path.resolve(__dirname, '..');

/** Bundle the app's real modules (cores + resolver + costs + fetchers). */
const loadModules = (extraEntries = []) => {
    const tmp = path.join(os.tmpdir(), `ablation-modules-${process.pid}-${extraEntries.length}.cjs`);
    const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));
    esbuild.buildSync({
        stdin: {
            contents: [
                `export * as rv from './src/services/signals/signalResolver';`,
                `export * as nrr from './src/utils/netRiskReward';`,
                `export * as md from './src/services/analysis/MarketDataService';`,
                `export * as regime from './src/services/market/regimeCore';`,
                `export * as profile from './src/services/market/volumeProfileCore';`,
                `export * as vwap from './src/services/market/vwapCore';`,
                `export * as flow from './src/services/market/orderFlowCore';`,
                `export * as effort from './src/services/market/effortResultCore';`,
                `export * as levels from './src/services/market/levelsCore';`,
                `export * as tm from './src/services/market/tradeMathCore';`,
                `export * as sc from './src/services/market/sessionConvention';`,
                ...extraEntries,
            ].join('\n'),
            resolveDir: ROOT,
            sourcefile: 'ablation-entry.ts',
            loader: 'ts',
        },
        bundle: true,
        platform: 'node',
        format: 'cjs',
        outfile: tmp,
        logLevel: 'error',
    });
    try {
        delete require.cache[tmp];
        return require(tmp);
    } finally {
        delete require.cache[tmp];
        try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    }
};

const mulberry32 = (seed) => {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

/** One flag parser for every option. `--key value` and `--key=value` are both
 *  accepted; a bare token, or a value that looks like another flag, is an
 *  error instead of a silently dropped sample. This replaces the earlier
 *  per-flag `indexOf` scans and the one-off `--arms` space-list guard. */
const parseArgs = (argv) => {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (!token.startsWith('--')) throw new Error(`unexpected argument "${token}"`);
        const eq = token.indexOf('=');
        if (eq > 2) { out[token.slice(2, eq)] = token.slice(eq + 1); continue; }
        const key = token.slice(2);
        if (key === 'dry-run') { out[key] = true; continue; }
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) throw new Error(`--${key} needs a value`);
        out[key] = next;
        i += 1;
    }
    return out;
};

// ─── declared configuration (printed into every report) ─────────────────

const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT'];
const DECISION_GRID_HOURS = 4;
const LOOKBACK_DAYS = 30;
const HORIZON_HOURS = 48;
const CONFIDENCE_TO_P = { 1: 0.25, 2: 0.5, 3: 0.7, 4: 0.85 };
const ARMS = {
    baseline: {
        label: 'baseline (48×1h OHLCV rows, no pack)',
        pack: null,
    },
    volume: {
        label: '+volume/auction pack',
        pack: 'volume',
    },
    regime: {
        label: '+regime/levels/trade-math pack',
        pack: 'regime',
    },
};
const PREDECLARED_COMPARISONS = [
    ['baseline', 'volume'],
    ['baseline', 'regime'],
    ['volume', 'regime'],
];

const HOUR = 3_600_000;

// ─── as-of tape + packs ─────────────────────────────────────────────────

const fmtPx = (v) => Number(v.toPrecision(6));

/** The as-of 1h tape for a decision: ends BEFORE the decision closes.
 *  100 bars — the regime read needs ≥80, and every arm sees the same tape.
 *  Returns the closed tape plus how many bars the ranged fetch returned AFTER
 *  the decision and the filter removed. That count is the evidence the filter
 *  did work; the closed tape alone cannot show it (the filter is what makes it
 *  clean). */
// ── as-of tape cache (bench runs only) ────────────────────────────────
// A live learning run fetches the SAME historical windows again and again
// (history and eval samples share symbols and overlapping lookbacks); on
// 2026-12-07 that was 240+ REST round-trips and ~70 of the 72 minutes. The
// cache stores exactly the RAW rows the fetcher returned, keyed by the window,
// under the gitignored `.probe-artifacts/bench-tape-cache/`. The as-of filter
// still runs on every read — a cached tape is filtered exactly like a fresh
// one, so `0 as-of invariant failure(s)` is checked on the same path.
const TAPE_CACHE_DIR = path.join(ROOT, '.probe-artifacts', 'bench-tape-cache');
const tapeCacheStats = { hits: 0, misses: 0 };
let tapeCacheEnabled = true;

const setTapeCache = (on) => { tapeCacheEnabled = on !== false; };
const tapeCacheStatsSnapshot = () => ({ hits: tapeCacheStats.hits, misses: tapeCacheStats.misses });

const tapeCacheKey = (kind, symbol, interval, startMs, endMs) =>
    `${kind}-${symbol}-${interval}-${startMs}-${endMs}`.replace(/[^A-Za-z0-9_.-]/g, '_');

const readTapeCache = (file) => {
    try {
        const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Array.isArray(rows) || rows.length === 0) return null;
        if (!rows.every(r => r && Number.isFinite(r.time) && Number.isFinite(r.close))) return null;
        return rows;
    } catch { return null; }
};

const writeTapeCache = (file, rows) => {
    if (!Array.isArray(rows) || rows.length === 0) return;
    try { fs.mkdirSync(TAPE_CACHE_DIR, { recursive: true }); fs.writeFileSync(file, JSON.stringify(rows)); } catch { /* cache is best effort */ }
};

const cachedFetchFromTime = async (md, kind, symbol, interval, startMs, endMs) => {
    const file = path.join(TAPE_CACHE_DIR, `${tapeCacheKey(kind, symbol, interval, startMs, endMs)}.json`);
    if (tapeCacheEnabled) {
        const cached = readTapeCache(file);
        if (cached) { tapeCacheStats.hits += 1; return cached; }
        tapeCacheStats.misses += 1;
    }
    const rows = await md.fetchFuturesOHLCVFromTime(symbol, interval, startMs, endMs);
    if (tapeCacheEnabled) writeTapeCache(file, rows);
    return rows;
};

/** Bar length of every interval an as-of read may ask for. */
const INTERVAL_MS = Object.freeze({ '5m': 5 * 60_000, '15m': 15 * 60_000, '1h': HOUR, '4h': 4 * HOUR, '1d': 24 * HOUR });

/** The as-of tape on any interval: `bars` CLOSED bars ending at or before
 *  `decisionTime`. The fetch window ends AT the decision and the closed-tape
 *  filter drops every bar that closes after it, whatever the fetcher returned.
 *  On 1h this is byte-for-byte the window (and cache key) `asOfTape` always
 *  used. Shared with scripts/eval-mcp.cjs, the agent eval's past-only server. */
const asOfCandles = async (md, symbol, interval, decisionTime, bars) => {
    const step = INTERVAL_MS[interval];
    if (!step) throw new Error(`unsupported interval "${interval}" (one of ${Object.keys(INTERVAL_MS).join(', ')})`);
    const start = decisionTime - bars * step - step;
    const raw = await cachedFetchFromTime(md, 'asof', symbol, interval, start, decisionTime);
    const closed = raw.filter(c => c.time + step <= decisionTime);
    return { tape: closed, rawCount: raw.length, dropped: raw.length - closed.length };
};

const asOfTape = (md, symbol, decisionTime, bars = 100) => asOfCandles(md, symbol, '1h', decisionTime, bars);

/** The post-decision 5m tape the resolver labels against. */
const postTape = async (md, symbol, decisionTime, horizonHours) => {
    const end = decisionTime + horizonHours * HOUR;
    const raw = await cachedFetchFromTime(md, 'post', symbol, '5m', decisionTime, end);
    return raw.filter(c => c.time + 5 * 60_000 <= end);
};

/** The provider-free stand-in every dry run decides with: long when the last
 *  close is above the close 12 bars earlier, else short; 1 ATR stop, 2 ATR
 *  target, conviction 3. It exercises the scoring path and says nothing about
 *  a model. */
const standInDecision = (tape, atr) => {
    const closes = tape.map(c => c.close);
    const last = closes[closes.length - 1];
    const up = last > closes[closes.length - 13];
    return { direction: up ? 'long' : 'short', entry: last, stop: up ? last - atr : last + atr, target: up ? last + 2 * atr : last - 2 * atr, confidence: 3 };
};

/** One sample's grading inputs: the as-of 1h tape, its ATR and regime tag,
 *  and the post-decision tape the resolver labels against — or the reason it
 *  was skipped (`integrity: true` marks a look-ahead, which must stay at 0). */
const prepareSample = async (m, s) => {
    let asOf;
    try { asOf = await asOfTape(m.md, s.symbol, s.decisionTime); } catch (e) { return { skip: `tape fetch failed: ${e.message}` }; }
    const tape = asOf.tape;
    if (tape.length < 30) return { skip: `thin tape (${tape.length})` };
    if (tape.some(c => c.time + HOUR > s.decisionTime)) return { skip: 'look-ahead in as-of tape', integrity: true };
    const atrSeries = m.regime.atrSeries(tape, 14);
    const atr = atrSeries.length ? atrSeries[atrSeries.length - 1] : 0;
    if (!(atr > 0)) return { skip: 'ATR not measurable' };
    let post;
    try { post = await postTape(m.md, s.symbol, s.decisionTime, HORIZON_HOURS); } catch (e) { return { skip: `post tape failed: ${e.message}` }; }
    const reg = m.regime.regimeRead(tape);
    return { tape, atr, post, dropped: asOf.dropped, regimeId: reg ? `${reg.direction}:${reg.volatility}` : 'unknown' };
};

/** The volume/auction pack, from the as-of tape only. */
const buildVolumePack = (m, tape, atr) => {
    const lines = [];
    const prices = [];
    const prof = m.profile.buildVolumeProfile(tape.slice(-48), { bins: 24 });
    if (prof) {
        const last = tape[tape.length - 1].close;
        prices.push(prof.poc, prof.valueAreaLow, prof.valueAreaHigh);
        lines.push(`volume_profile(48×1h): POC ${fmtPx(prof.poc)}, VA ${fmtPx(prof.valueAreaLow)}–${fmtPx(prof.valueAreaHigh)}, price ${m.profile.pricePositionVsValue(prof, last)} value; POC ${fmtPx(Math.abs(last - prof.poc) / atr)} ATR away; migration ${prof.developingPoc?.migration ?? 'n/a'}`);
    }
    const vw = m.vwap.computeVwap(tape.slice(-24));
    if (vw) {
        const last = tape[tape.length - 1].close;
        const pos = m.vwap.vwapPosition(vw, tape.slice(-24), last);
        prices.push(vw.vwap);
        lines.push(`vwap(24h): ${fmtPx(vw.vwap)}, price ${pos?.side ?? '?'} at ${fmtPx(Math.abs(last - vw.vwap) / atr)} ATR; participants ${pos?.verdict.replace(/_/g, ' ')} (estimate)`);
    }
    const series = m.flow.deltaSeries(tape.slice(-48));
    if (series) {
        const div = m.flow.cvdDivergence(tape, series, 20);
        const events = m.flow.flowEvents(tape, atr, 48);
        lines.push(`order_flow(48×1h): CVD ${Math.round(series.cvd)}, last-20 net delta ${Math.round(series.deltas.slice(-20).reduce((s, d) => s + d.delta, 0))}${div ? `, ${div} price/CVD divergence` : ''}${events?.events.length ? `, ${events.events.length} absorption/exhaustion event(s)` : ''} (delta is an ESTIMATE from taker volume)`);
    }
    const eff = m.effort.effortVsResult(tape, atr, { recentBars: 10 });
    if (eff) {
        const notable = eff.bars.filter(b => b.read !== 'routine').map(b => `${b.read}@${b.rvol}×`).join(', ');
        lines.push(`effort_vs_result: ${notable || 'all routine'}; vol/price corr ${eff.volumePriceCorrelation}${eff.divergence ? ` (${eff.divergence} divergence)` : ''}`);
    }
    return { lines, prices };
};

/** The regime/levels/trade-math pack, from the as-of tape only. */
const buildRegimePack = (m, tape, atr, symbol) => {
    const lines = [];
    const prices = [];
    const reg = m.regime.regimeRead(tape);
    if (reg) {
        lines.push(`regime(1h): ${reg.direction} (ADX ${reg.directionStrength}, efficiency ${reg.efficiency}, dwell ${reg.dwell} bars) · volatility ${reg.volatility}${reg.atrPercentile !== null ? ` (ATR p${reg.atrPercentile})` : ''} · regime_id ${reg.regimeId}`);
    }
    const last = tape[tape.length - 1].close;
    prices.push(last);
    const dayStart = m.sc.utcDayStart(last ? tape[tape.length - 1].time : 0);
    const prevDay = tape.filter(c => c.time >= dayStart - 24 * HOUR && c.time < dayStart);
    if (prevDay.length >= 4) {
        const hi = Math.max(...prevDay.map(c => c.high));
        const lo = Math.min(...prevDay.map(c => c.low));
        prices.push(hi, lo);
        lines.push(`levels: prev_utc_day high ${fmtPx(hi)} (${fmtPx(Math.abs(last - hi) / atr)} ATR), low ${fmtPx(lo)} (${fmtPx(Math.abs(last - lo) / atr)} ATR)`);
    }
    // COSTS, not a bracket. This pack must not print a ready-made
    // entry/stop/target: the arm would be scored partly on parroting the
    // harness's own numbers (the N=80 run's regime comparison was confounded
    // by exactly that line). What belongs here is what trade-math KNOWS —
    // what a round trip costs at a given stop distance — direction-agnostic.
    const cost = m.nrr.roundTripCostR({ stopDistancePct: (atr / last) * 100 });
    lines.push(`trade_math: a 1R-stop round trip costs ~${cost.costR}R per side at the current 14-bar ATR stop distance${cost.known ? '' : ' (cost model incomplete)'}`);
    return { lines, prices };
};

// ─── the model call ─────────────────────────────────────────────────────

// Provider call diagnostics. Printed by the learning benchmark and written
// into its artifact, so a run can say what the gateway did to it instead of
// silently losing a sample (the 2026-12-07 run lost eval #30 to a thrown
// "fetch failed" that the status-only retry loop never saw).
const providerStats = { http429: 0, networkRetries: 0, failedCalls: 0 };
const providerStatsSnapshot = () => ({ ...providerStats });

/** A transport failure (DNS, socket reset, offline) as opposed to an HTTP
 *  answer. Those are the errors `fetch` THROWS; they used to bypass retries. */
const isTransportError = (e) => {
    const code = String(e && e.code || '');
    const msg = String(e && e.message || e || '');
    return /fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|UND_ERR|ABORT_ERR|socket hang up|timeout|network/i.test(`${code} ${msg}`);
};

const callModel = async (cfg, messages) => {
    // Gateways hand you either the API root or the full completions URL —
    // accept both.
    const url = `${cfg.baseUrl.replace(/\/$/, '').replace(/\/chat\/completions$/, '')}/chat/completions`;
    // Free-tier gateways throttle: a 429/5xx is a WAIT, not a failed sample;
    // so is a thrown transport error. Three attempts, exponential backoff with
    // jitter so parallel workers do not retry in lockstep.
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await new Promise(r => setTimeout(r, 10_000 * attempt + Math.floor(Math.random() * 1_500)));
        // Some reasoning gateways reject any temperature but 1.0 (SubQ's
        // subq-savant-1.4), and some reject the field entirely. `cfg.temperature`
        // is opt-in: undefined keeps the historical 0.2 request byte-identical,
        // null omits the field, a number sends exactly that value.
        const temperature = cfg.temperature === undefined ? 0.2 : cfg.temperature;
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
                body: JSON.stringify({
                    model: cfg.model,
                    messages,
                    ...(temperature === null ? {} : { temperature }),
                    max_tokens: 8000,
                }),
                // A gateway that accepts the connection then never answers
                // hangs the whole benchmark (one stalled socket sat for 70 min
                // on 2026-12-07 with 0.03s CPU). Bound every call so it hits
                // the transport retry above instead.
                // `globalThis` because eslint's script globals do not name
                // AbortSignal, and the runtime (Node 18+) always provides it.
                signal: globalThis.AbortSignal.timeout(180_000),
            });
            if (res.ok) {
                // A body can drop mid-stream too (`res.json()` throwing is the
                // same transport failure as the request never answering); the
                // surrounding catch retries it.
                const data = await res.json();
                const msg = data?.choices?.[0]?.message ?? {};
                // Reasoning models put the thinking in `reasoning` and may leave
                // `content` null when the budget cut them mid-thought — parse
                // whichever carries the JSON.
                const text = msg.content ?? msg.reasoning ?? '';
                const tokens = data?.usage?.total_tokens ?? 0;
                return { text, tokens };
            }
            if (res.status === 429) providerStats.http429 += 1;
            lastError = new Error(`provider ${res.status}: ${(await res.text()).slice(0, 200)}`);
            if (res.status !== 429 && res.status < 500) break; // auth/shape errors do not retry
        } catch (e) {
            lastError = e instanceof Error ? e : new Error(String(e));
            if (!isTransportError(e)) break;
            // Count the retry only when another attempt will actually run.
            if (attempt < 2) providerStats.networkRetries += 1;
            continue;
        }
    }
    providerStats.failedCalls += 1;
    throw lastError;
};

const parseDecision = (text) => {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
        const d = JSON.parse(match[0]);
        const direction = ['long', 'short', 'abstain'].includes(String(d.direction)) ? String(d.direction) : null;
        if (!direction) return null;
        const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
        return {
            direction,
            entry: num(d.entry),
            stop: num(d.stop),
            target: num(d.target),
            confidence: [1, 2, 3, 4].includes(Number(d.confidence)) ? Number(d.confidence) : null,
        };
    } catch {
        return null;
    }
};

const SYSTEM_PROMPT = [
    'You are a discretionary crypto perp trader making ONE decision on one symbol at a fixed point in time.',
    'Answer with a SINGLE JSON object and nothing else:',
    '{"direction":"long|short|abstain","entry":number,"stop":number,"target":number,"confidence":1-4}',
    'entry/stop/target are absolute prices; confidence expresses your probability that the trade reaches its target before its stop (1=low .. 4=high).',
    'Abstain when the tape gives you nothing — abstaining is a decision, not a failure. Never invent a number the tape or the notes did not give you.',
].join('\n');

const userPrompt = (symbol, decisionIso, tape, packLines) => {
    const rows = tape.slice(-48).map(c =>
        `${new Date(c.time).toISOString().slice(5, 16)} O${fmtPx(c.open)} H${fmtPx(c.high)} L${fmtPx(c.low)} C${fmtPx(c.close)} V${Math.round(c.volume)}`).join('\n');
    return [
        `Symbol ${symbol}. Decision time ${decisionIso}. The rows below are CLOSED 1h bars ending BEFORE the decision time — nothing after it exists for you.`,
        '',
        rows,
        '',
        ...(packLines && packLines.length ? ['COMPUTED MARKET NOTES (as-of the decision time, from closed bars — quote these numbers, do not restate others):', ...packLines, ''] : []),
        'Give your one JSON decision now.',
    ].join('\n');
};

// ─── scoring (shared with scripts/learning-benchmark.cjs and harness-benchmark.cjs) ──

/** Score one parsed decision: grounding of its stated levels, then the
 *  model's own bracket through the REAL resolver over the post tape. The net
 *  R is the resolver's own `outcomeR` — the same cost the card and the
 *  journal charge (recomputing it here once let a second cost model decide
 *  the eval). Returns the row fields an arm stores. */
const scoreDecision = (m, decision, { tape, post, atr, decisionTime, packPrices = [] }) => {
    if (!decision) return { outcome: 'unparseable', netR: null, brier: null, hallucination: null };
    if (decision.direction === 'abstain') return { outcome: 'abstain', netR: null, brier: null, hallucination: 0 };
    // Grounding: a stated level counts as grounded when it sits within
    // 0.15×ATR of (a) a pack-printed PRICE (not any number in the line —
    // bars/bins/ATR multiples are not levels), or (b) a price the tape itself
    // printed (rows are visible to every arm).
    const tapePrices = [];
    for (const c of tape.slice(-48)) tapePrices.push(c.open, c.high, c.low, c.close);
    const grounded = (p) => (packPrices.some(v => Math.abs(v - p) <= 0.15 * atr) || tapePrices.some(v => Math.abs(v - p) <= 0.15 * atr)) ? 1 : 0;
    const stated = [decision.entry, decision.stop, decision.target].filter(v => v !== null);
    const hallucination = stated.length ? 1 - stated.reduce((sum, p) => sum + grounded(p), 0) / stated.length : null;
    const isLong = decision.direction === 'long';
    const entry = decision.entry ?? tape[tape.length - 1].close;
    const stop = decision.stop ?? (isLong ? entry - atr : entry + atr);
    const target = decision.target ?? (isLong ? entry + 2 * atr : entry - 2 * atr);
    const bracket = { direction: isLong ? 'long' : 'short', entry, stop, target, emittedAt: decisionTime, expiresAt: decisionTime + HORIZON_HOURS * HOUR };
    const resolution = m.rv.resolveSignal(bracket, post, [], decisionTime + HORIZON_HOURS * HOUR);
    const netR = resolution && Number.isFinite(resolution.outcomeR)
        ? Math.round(resolution.outcomeR * 10000) / 10000
        : null;
    let won = null;
    if (resolution) {
        if (resolution.status === 'won') won = 1;
        else if (resolution.status === 'lost') won = 0;
        else if (resolution.status === 'expired') won = netR !== null && netR > 0 ? 1 : 0;
    }
    const brier = won !== null && decision.confidence ? (CONFIDENCE_TO_P[decision.confidence] - won) ** 2 : null;
    return {
        outcome: resolution?.status ?? 'open', netR, brier, hallucination,
        grossR: resolution?.grossR ?? null, costR: resolution?.feeR ?? null,
        resolvedAt: resolution ? (resolution.exitAt ?? decisionTime + HORIZON_HOURS * HOUR) : null,
    };
};

/** Per-arm statistics over its rows. */
const armStats = (rows) => {
    const scored = rows.filter(r => typeof r.netR === 'number');
    const resolved = rows.filter(r => r.outcome === 'won' || r.outcome === 'lost');
    const wins = rows.filter(r => r.outcome === 'won').length;
    const abstains = rows.filter(r => r.outcome === 'abstain').length;
    const briers = rows.filter(r => r.brier !== null).map(r => r.brier);
    const hals = rows.filter(r => r.hallucination !== null).map(r => r.hallucination);
    const tokens = rows.filter(r => r.tokens > 0).map(r => r.tokens);
    const mean = (xs) => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
    // Abstain and unparseable are DECISIONS with no bracket: they are not
    // missing data. `avgNetR` is the resolved-only view; `avgNetRAll`
    // scores every processed row, with a non-decision at 0, so an arm
    // cannot look better by abstaining on the setups it would lose.
    const netRAll = rows.map(r => typeof r.netR === 'number' ? r.netR : 0);
    return {
        n: rows.length, scored: scored.length, abstainRate: rows.length ? abstains / rows.length : null,
        hitRate: resolved.length ? wins / resolved.length : null, resolved: resolved.length,
        avgNetR: mean(scored.map(r => r.netR)),
        avgNetRAll: mean(netRAll),
        brier: mean(briers), brierN: briers.length,
        hallucinationRate: mean(hals),
        avgTokens: mean(tokens),
        perRegime: Object.entries(rows.reduce((acc, r) => {
            (acc[r.regimeId] = acc[r.regimeId] || []).push(r);
            return acc;
        }, {})).map(([rid, rs]) => {
            const sc = rs.filter(r => typeof r.netR === 'number');
            return { regime: rid, n: rs.length, avgNetR: mean(sc.map(r => r.netR)) };
        }),
    };
};

/** Paired bootstrap (10k) of the mean A−B difference over the sample keys
 *  both maps hold. Fewer than 5 common samples → no CI ("cannot tell yet"). */
const pairedBootstrap = (byIdxA, byIdxB, seed) => {
    const common = [...byIdxA.keys()].filter(k => byIdxB.has(k));
    if (common.length < 5) return { common: common.length, ci: null };
    const diffs = common.map(k => byIdxA.get(k) - byIdxB.get(k));
    const brng = mulberry32(seed + 1);
    const means = [];
    for (let b = 0; b < 10_000; b++) {
        let acc = 0;
        for (let i = 0; i < diffs.length; i++) acc += diffs[Math.floor(brng() * diffs.length)];
        means.push(acc / diffs.length);
    }
    means.sort((x, y) => x - y);
    return { common: common.length, mean: diffs.reduce((s, d) => s + d, 0) / diffs.length, ci: [means[250], means[9750]] };
};

// ─── main ───────────────────────────────────────────────────────────────

const main = async () => {
    const args = parseArgs(process.argv.slice(2));
    const dryRun = args['dry-run'] === true;
    const perArm = Math.max(2, Number(args.samples) || 40);
    const seed = Number(args.seed) || 20261107;
    const armNames = args.arms
        ? String(args.arms).split(',').map(a => a.trim()).filter(Boolean)
        : ['baseline', 'volume', 'regime'];
    for (const a of armNames) if (!ARMS[a]) { console.error(`unknown arm "${a}"`); process.exit(1); }
    if (armNames.length === 0) { console.error('ablation: --arms resolved to zero arms (use --arms baseline,volume,regime)'); process.exit(1); }

    const cfg = {
        baseUrl: process.env.AUGUST_EVAL_BASE_URL,
        apiKey: process.env.AUGUST_EVAL_API_KEY,
        model: process.env.AUGUST_EVAL_MODEL,
    };
    if (!dryRun && (!cfg.baseUrl || !cfg.apiKey || !cfg.model)) {
        console.error('ablation: a real run needs AUGUST_EVAL_BASE_URL, AUGUST_EVAL_API_KEY and AUGUST_EVAL_MODEL (or use --dry-run).');
        process.exit(1);
    }

    const m = loadModules();
    const rng = mulberry32(seed);

    // ── sample grid: time-blocked, seeded, arm-agnostic ────────────────
    // The grid is anchored to a wall-clock `now`. `--anchor <iso|ms>` pins
    // that anchor so a re-run with the same seed walks the SAME population —
    // "same seed" alone does not, because Date.now() moves. The chosen anchor
    // and the full sample list go into the artifact either way, so any run is
    // reproducible from its own file.
    const anchorArg = args.anchor;
    const anchorMs = bench.resolveAnchor(anchorArg, 'ablation');
    const now = anchorMs;
    const gridStart = now - LOOKBACK_DAYS * 24 * HOUR;
    const horizonEnd = now - HORIZON_HOURS * HOUR; // a sample needs its horizon resolved
    const slots = [];
    for (let t = gridStart; t <= horizonEnd; t += DECISION_GRID_HOURS * HOUR) slots.push(t);
    // EVERY (symbol, time) pair is a candidate; the seeded shuffle then takes
    // the first `perArm` of the combined pool. The old loop filled the first
    // symbol to `perArm` and `break outer`, so the default N=40 was BTC-only
    // while the report claimed a multi-symbol grid.
    const pairs = [];
    for (const sym of SYMBOLS) for (const t of slots) pairs.push({ symbol: sym, decisionTime: t });
    const samples = sampleSlots(pairs, perArm, rng);
    console.log(`ablation: ${samples.length} samples per arm × ${armNames.length} arms (${armNames.join(', ')}), seed ${seed}, horizon ${HORIZON_HOURS}h`);
    console.log(`  comparisons (PRE-DECLARED): ${PREDECLARED_COMPARISONS.map(([a, b]) => `${a} vs ${b}`).join('; ')} — no sweep, no post-hoc pairs`);

    // ── per-sample data: as-of tape, label machinery, packs ────────────
    const results = {}; // arm -> array of per-sample outcomes
    for (const a of armNames) results[a] = [];
    let droppedPostDecision = 0;
    let integrityFailures = 0;
    // Every skipped sample lands here — a run that lost half its fetches must
    // not be able to report its n without the loss being in the artifact.
    const skipLog = [];
    const skip = (si, symbol, reason) => { skipLog.push({ sample: si, symbol, reason }); };

    const concurrency = Math.max(1, Math.min(12, Number(args.concurrency) || 6));
    let cursor = 0;
    let done = 0;
    const processSample = async (si) => {
        const s = samples[si];
        const decisionIso = new Date(s.decisionTime).toISOString();
        let asOf;
        try {
            asOf = await asOfTape(m.md, s.symbol, s.decisionTime);
        } catch (e) {
            console.log(`  ⚠ sample ${si} ${s.symbol}: tape fetch failed (${e.message}) — skipped`);
            skip(si, s.symbol, `tape fetch failed: ${e.message}`);
            return;
        }
        const tape = asOf.tape;
        droppedPostDecision += asOf.dropped;
        if (tape.length < 30) { console.log(`  ⚠ sample ${si} ${s.symbol}: thin tape (${tape.length}) — skipped`); skip(si, s.symbol, `thin tape (${tape.length})`); return; }

        // INTEGRITY: no closed bar at/after the decision. The filter above is
        // what makes this true; `asOf.dropped` is the independent evidence that
        // the filter actually removed post-decision bars the fetch returned.
        if (tape.some(c => c.time + HOUR > s.decisionTime)) {
            integrityFailures += 1;
            console.log(`  ⚠ sample ${si}: LOOK-AHEAD detected in the as-of tape — skipped and counted`);
            skip(si, s.symbol, 'look-ahead in as-of tape');
            return;
        }
        const atrSeries = m.regime.atrSeries(tape, 14);
        const atr = atrSeries.length ? atrSeries[atrSeries.length - 1] : 0;
        if (!(atr > 0)) { console.log(`  ⚠ sample ${si}: ATR not measurable — skipped`); skip(si, s.symbol, 'ATR not measurable'); return; }

        // The regime tag (the per-regime breakdown depends on it).
        const reg = m.regime.regimeRead(tape);
        const regimeId = reg ? `${reg.direction}:${reg.volatility}` : 'unknown';

        // The arm packs (computed once per sample — arm-agnostic inputs).
        const packs = {};
        if (armNames.includes('volume')) packs.volume = buildVolumePack(m, tape, atr);
        if (armNames.includes('regime')) packs.regime = buildRegimePack(m, tape, atr, s.symbol);

        // Post tape for labels (fetched once per sample).
        let post;
        try {
            post = await postTape(m.md, s.symbol, s.decisionTime, HORIZON_HOURS);
        } catch (e) {
            console.log(`  ⚠ sample ${si}: post tape failed (${e.message}) — skipped`);
            skip(si, s.symbol, `post tape failed: ${e.message}`);
            return;
        }

        for (const arm of armNames) {
            const pack = ARMS[arm].pack ? packs[ARMS[arm].pack] : null;
            const packLines = pack ? pack.lines : null;
            let decision = null;
            let tokens = 0;
            if (dryRun) {
                // Dry run: a deterministic stand-in decision so the scoring
                // path is exercised end to end without a provider.
                decision = standInDecision(tape, atr);
                tokens = 0;
            } else {
                try {
                    const r = await callModel(cfg, [
                        { role: 'system', content: SYSTEM_PROMPT },
                        { role: 'user', content: userPrompt(s.symbol, decisionIso, tape, packLines) },
                    ]);
                    tokens = r.tokens;
                    decision = parseDecision(r.text);
                } catch (e) {
                    console.log(`  ⚠ sample ${si} ${arm}: model call failed (${e.message})`);
                }
            }
            // A non-decision is a ROW, not an exit: `continue` advances to the
            // next ARM. A `return` here would abandon the remaining arms for
            // this sample, and the per-arm stats would be censored by whatever
            // the baseline happened to do — exactly the bug the N=80 run had
            // (an abstaining/failing baseline silently removed the sample from
            // every later arm). Every processed sample yields one row per arm.
            if (!decision) {
                results[arm].push({ sample: si, symbol: s.symbol, regimeId, outcome: 'unparseable', netR: null, brier: null, hallucination: null, tokens });
                continue;
            }
            if (decision.direction === 'abstain') {
                results[arm].push({ sample: si, symbol: s.symbol, regimeId, outcome: 'abstain', netR: null, brier: null, hallucination: 0, tokens });
                continue;
            }

            const scored = scoreDecision(m, decision, { tape, post, atr, decisionTime: s.decisionTime, packPrices: pack ? pack.prices : [] });
            results[arm].push({ sample: si, symbol: s.symbol, regimeId, tokens, ...scored });
        }
        done += 1;
        if (done % 5 === 0 || done === samples.length) console.log(`  … ${done}/${samples.length} samples done`);
    };
    // Workers pull the next sample when free — sample i never waits for
    // sample i-1, which is where the sequential run spent most of its wall
    // clock. The pool bound keeps the free gateway out of permanent 429s;
    // the per-call retry (already in) is the second line of defense.
    await Promise.all(Array.from({ length: Math.min(concurrency, samples.length) }, async () => {
        while (cursor < samples.length) {
            const si = cursor;
            cursor += 1;
            await processSample(si);
        }
    }));

    // ── report ──────────────────────────────────────────────────────────
    const stat = (arm) => armStats(results[arm]);

    console.log('\n── per-arm results ──');
    const stats = {};
    for (const arm of armNames) {
        stats[arm] = stat(arm);
        const s = stats[arm];
        console.log(`${arm}: n=${s.n} scored=${s.scored} abstain=${s.abstainRate === null ? '—' : (s.abstainRate * 100).toFixed(0) + '%'}`
            + ` hitRate=${s.hitRate === null ? '—' : (s.hitRate * 100).toFixed(0) + '%'} (of ${s.resolved})`
            + ` avgNetR=${s.avgNetR === null ? '—' : s.avgNetR.toFixed(3)} (scored)`
            + ` avgNetRAll=${s.avgNetRAll === null ? '—' : s.avgNetRAll.toFixed(3)} (non-decision=0)`
            + ` Brier=${s.brier === null ? '—' : s.brier.toFixed(3)} (n=${s.brierN})`
            + ` halluc=${s.hallucinationRate === null ? '—(no pack reference)' : (s.hallucinationRate * 100).toFixed(0) + '%'}`
            + ` tokens/decision=${s.avgTokens === null ? '—' : Math.round(s.avgTokens)}`);
        for (const pr of s.perRegime) {
            console.log(`    ${pr.regime}: n=${pr.n} avgNetR=${pr.avgNetR === null ? '—' : pr.avgNetR.toFixed(3)}`);
        }
    }

    // Paired bootstrap over common SCORED samples.
    const bootstrapCI = (armA, armB) => pairedBootstrap(
        bench.pairRows(results[armA], r => r.netR, { keep: r => typeof r.netR === 'number' }),
        bench.pairRows(results[armB], r => r.netR, { keep: r => typeof r.netR === 'number' }),
        seed,
    );

    console.log('\n── the three pre-declared comparisons (paired bootstrap, 10k) ──');
    for (const [a, b] of PREDECLARED_COMPARISONS) {
        if (!armNames.includes(a) || !armNames.includes(b)) continue;
        const r = bootstrapCI(a, b);
        if (!r.ci) { console.log(`${a} vs ${b}: only ${r.common} common scored samples — cannot tell yet, larger N`); continue; }
        const straddle = r.ci[0] <= 0 && r.ci[1] >= 0;
        console.log(`${a} vs ${b}: mean ΔnetR ${(r.mean).toFixed(3)} R, 95% CI [${r.ci[0].toFixed(3)}, ${r.ci[1].toFixed(3)}] over ${r.common} paired samples`
            + ` → ${straddle ? 'CANNOT TELL YET (CI straddles zero — larger N), not "no effect"' : (r.mean > 0 ? `${a} helps` : `${b} helps`)}`);
    }

    console.log(`\nintegrity: ${integrityFailures} as-of invariant failures (must be 0); ${droppedPostDecision} post-decision bar(s) the ranged fetch returned and the filter removed (evidence the filter ran, not a look-ahead detection)`);
    if (skipLog.length) {
        const byReason = skipLog.reduce((acc, s) => { const key = s.reason.split(':')[0].split('(')[0].trim(); acc[key] = (acc[key] || 0) + 1; return acc; }, {});
        console.log(`skipped: ${skipLog.length}/${samples.length} samples never reached the arms — ${Object.entries(byReason).map(([r, n]) => `${r} ×${n}`).join(', ')}`);
    } else {
        console.log('skipped: 0');
    }
    console.log('multiple-testing control: exactly the three comparisons declared in docs/plans/tools-upgrade.md §8 were computed.');

    const artifact = {
        seed,
        anchor: new Date(now).toISOString(),
        anchorIsDefault: anchorArg === undefined,
        perArm,
        arms: armNames,
        samples: samples.length,
        sampleList: samples.map(s => ({ symbol: s.symbol, decisionTime: s.decisionTime })),
        integrityFailures,
        droppedPostDecisionBars: droppedPostDecision,
        skipped: skipLog,
        results: Object.fromEntries(armNames.map(a => [a, results[a]])),
    };
    bench.writeArtifact('ablation', artifact);
    if (dryRun) console.log('\nDRY RUN COMPLETE — the harness, packs and labels work; a real run needs the AUGUST_EVAL_* env.');
};

/** EVERY (symbol, time) pair is a candidate; the seeded shuffle then takes
 *  the first `perArm` of the combined pool, so the population is multi-symbol
 *  rather than filling one symbol first (the BTC-only bug this replaced).
 *  Shuffles a COPY — the caller's pool stays in order, and the contracts can
 *  reuse it for the multi-symbol and reproducibility pins. */
const sampleSlots = (pairs, perArm, rng) => {
    const pool = pairs.slice();
    for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, Math.max(0, perArm | 0));
};

/** A minimal localStorage for the bundled stores (Node has none) — the
 *  benchmarks run the shipped learning stores against it. */
const installStorage = (entries = {}) => {
    const map = new Map(Object.entries(entries));
    globalThis.localStorage = {
        get length() { return map.size; },
        key: (i) => [...map.keys()][i] ?? null,
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
        removeItem: (k) => { map.delete(k); },
        clear: () => map.clear(),
    };
};

// Exported for scripts/check-contracts.cjs only; requiring this file must not
// run the harness, so the invocation is guarded.
module.exports = {
    sampleSlots, mulberry32,
    // Shared with scripts/learning-benchmark.cjs — one scorer, one prompt, one
    // as-of tape for every harness that grades a model on the past.
    loadModules, parseArgs, asOfTape, postTape, buildRegimePack, callModel, parseDecision,
    setTapeCache, tapeCacheStatsSnapshot, providerStatsSnapshot,
    SYSTEM_PROMPT, userPrompt, scoreDecision, armStats, pairedBootstrap, installStorage,
    SYMBOLS, DECISION_GRID_HOURS, HORIZON_HOURS, HOUR,
    // Shared with scripts/eval-mcp.cjs + scripts/agent-eval.cjs (bench:agents).
    asOfCandles, prepareSample, standInDecision, INTERVAL_MS, LOOKBACK_DAYS, CONFIDENCE_TO_P, fmtPx,
};

if (require.main === module) {
    main().catch((e) => {
        console.error(`ablation failed: ${e instanceof Error ? e.stack : String(e)}`);
        process.exit(1);
    });
}
