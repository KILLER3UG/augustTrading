/**
 * triggerCore — the pure half of STANDING TRIGGERS: "whenever X, do Y".
 *
 * A watch (watchService) fires once and lapses. A standing trigger is the
 * trader's own rule in plain words — "whenever BTC sweeps the Asia low, wake
 * August and check for a reclaim", "whenever funding goes past 0.05%,
 * re-check my open signals", "before any signal, always run trade_math" — and
 * it keeps firing until it expires or the trader removes it. The harness runs
 * it, so it never depends on the model remembering.
 *
 * EDGE, NOT LEVEL. Every clock condition fires on the TRANSITION into the
 * state, never while the state merely holds: price crossing a level (not
 * sitting beyond it), funding crossing the threshold, a session opening, a
 * session's range being swept (once per session instance). The first
 * observation after arming or a reload only RECORDS the state — STALE IS NOT
 * NEWS, the same ruling watchService follows. A cooldown stops a level that
 * chops back and forth from waking the desk every few seconds.
 *
 * ACCEPTANCE, NOT TOUCH. A price_cross fires on TWO consecutive closed 5m
 * bars beyond the level by default. `npm run bench:harness -- --only
 * triggers` replayed prior-day high/low crosses (O-156): on the mark 86%
 * traded back through within 30 min; one 5m close cut that to 79%; two closes
 * were chosen on an older window (61% vs 75%) and confirmed on a later one
 * that shares no bar (61% vs 79%, ~1 wake per trigger-day, 1h follow-through
 * 0.42 ATR vs 0.23) — docs/engineering/benchmarks.md, holdout trial.
 * `confirm: 'close'` (one bar) and `'touch'` (the first print) are opt-in.
 *
 * A RETEST IS EXPECTED (owner ruling, delegated 2026-12-04). Even after two
 * closes most breaks of a prior-day level retest it, so the `close2` wake
 * says so. `confirm: 'retest'` is the opt-in break-and-retest: it wakes only
 * after the break came back to the level and closed away again
 * (benchmarks.md, retest trial).
 *
 * `before_commit` is not on the clock: the desk loop consults it before an
 * emit_signal / present_trade and holds the call until the named tool has run
 * this turn.
 */
import { classifyUtcSession } from '../learning/executionAutopsyCore';
import {
    alertBanner, DEFAULT_MIN_SCORE, DEFAULT_MIN_VOLUME_USD, describeSetup, isBlind, MARKET_SCAN_INTERVALS, pickAlerts,
    type MarketScanInterval, type MarketScanResult, type MarketScanSpec,
} from './marketWatchCore';

export type TriggerSession = 'Asia' | 'London' | 'NewYork';

/** How a price_cross accepts a cross: two consecutive closed 5m bars beyond
 *  the level (`close2`, the default), one closed 5m bar (`close`), or the
 *  first mark through it (`touch`). See the header for the evidence. */
export type CrossConfirm = 'close2' | 'close' | 'touch' | 'retest';
export const DEFAULT_CROSS_CONFIRM: CrossConfirm = 'close2';

/** How far beyond the level a confirming 5m CLOSE must land, in ATR(14) on the
 *  same 5m tape: a close that only grazes the level is chop, not acceptance.
 *  Chosen on the 2026-12-07 replay — the default close2 rule whipsawed 62% of
 *  its wakes (declared line <= 50%) — by sweeping 0.25/0.35/0.50, then 0.6
 *  after the deadband state fix let genuine breakouts fire again: 0.5 read
 *  51% with the fix, 0.6 reads 49% at 0.91 wakes/day and 0.54 ATR follow-
 *  through. No usable ATR means no filter: the close confirmation runs exactly
 *  as before rather than inventing a distance. */
export const ATR_CLEARANCE_FRACTION = 0.6;

/** `retest` (opt-in): a close this close to the level, in % of it, counts as
 *  the retest, and the wake needs a close farther than this beyond it. Fixed
 *  before the trial (benchmarks.md), not tuned. */
export const RETEST_BAND_PCT = 0.2;
/** `retest`: a break that has not retested-and-held in this long is dropped. */
export const RETEST_WINDOW_MS = 4 * 60 * 60_000;

export type TriggerCondition =
    | { kind: 'price_cross'; symbol: string; level: number; side: 'above' | 'below'; confirm?: CrossConfirm }
    | { kind: 'funding'; symbol: string; thresholdPct: number }
    | { kind: 'session_open'; session: TriggerSession; symbol?: string }
    | { kind: 'session_sweep'; symbol: string; session: TriggerSession; side: 'high' | 'low' }
    | { kind: 'signal_resolved'; symbol?: string }
    | ({ kind: 'market_scan' } & MarketScanSpec)
    | { kind: 'before_commit'; requireTool: string };

export interface TriggerState {
    /** price_cross: which side of the level the last mark (or 5m close) was on. */
    side?: 'above' | 'below';
    /** price_cross by close: the open time of the last bar already read. */
    barTime?: number;
    /** price_cross `close2`: the side of the last close, confirmed or not. */
    lastCloseSide?: 'above' | 'below';
    /** price_cross `retest`: when the two-close break armed it (bar open ms). */
    brokeAt?: number;
    /** price_cross `retest`: a close has come back to (or through) the level. */
    retested?: boolean;
    /** funding: whether |funding| was at/over the threshold last read. */
    over?: boolean;
    /** session_open: the bucket at the last tick. */
    bucket?: string;
    /** session_sweep: the session instance (its start ms) already fired for. */
    sweptFor?: number;
    /** signal_resolved: resolutions at/before this time are already seen. */
    seenUntil?: number;
    /** market_scan: what the last finished scan covered. */
    scan?: { bar: number; at: number; listed: number; read: number; found: number };
    /** market_scan: coin and side, and when it was last alerted. */
    said?: Record<string, number>;
    /** market_scan: when a fire last woke the model. */
    wokeAt?: number;
}

export interface StandingTrigger {
    id: string;
    condition: TriggerCondition;
    /** What the trader asked to happen, in their words — handed to the seat. */
    instruction: string;
    /** The dock session that set it; its thread is the one woken. */
    sid?: string;
    createdAt: number;
    expiresAt: number;
    fires: number;
    lastFiredAt?: number;
    /** What the last fire said, so an agent that only lists can read it. */
    lastFire?: string;
    state: TriggerState;
}

export const TRIGGER_COOLDOWN_MS = 30 * 60_000;
export const TRIGGER_DEFAULT_DAYS = 14;
export const TRIGGER_MAX_DAYS = 60;
export const MAX_TRIGGERS = 12;
/** Tools a `before_commit` rule may require: reads and computes the desk can
 *  always run, never a write. */
export const BEFORE_COMMIT_TOOLS: readonly string[] = [
    'trade_math', 'get_key_levels', 'get_chart_view', 'get_market_packet', 'find_best_setups',
    'scan_confluence', 'session_search', 'desk_rules', 'skill_view',
];

/** The UTC hour each session opens (executionAutopsyCore's buckets). */
export const SESSION_OPEN_UTC_HOUR: Record<TriggerSession, number> = { Asia: 0, London: 7, NewYork: 13 };
const SESSION_CLOSE_UTC_HOUR: Record<TriggerSession, number> = { Asia: 7, London: 13, NewYork: 20 };

export const normaliseTriggerSymbol = (raw: string): string => {
    const s = String(raw || '').trim().toUpperCase().replace(/[-_/]/g, '').replace(/SWAP$/, '');
    if (!s) return '';
    return /USDT$|USDC$|USD$/.test(s) ? s : `${s}USDT`;
};

/** The most recent COMPLETED instance of a session before `nowMs`: its start
 *  and end. A session still in progress is not "the Asia range" yet. */
export const lastCompletedSession = (session: TriggerSession, nowMs: number): { start: number; end: number } => {
    const day = new Date(nowMs);
    const base = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
    const H = 3_600_000;
    let start = base + SESSION_OPEN_UTC_HOUR[session] * H;
    let end = base + SESSION_CLOSE_UTC_HOUR[session] * H;
    if (end > nowMs) { start -= 24 * H; end -= 24 * H; }
    return { start, end };
};

export interface SessionRange { start: number; end: number; high: number; low: number }

/** High/low of a session instance from bars that opened inside it. Null when
 *  the bars do not cover it (a gap is not a range). */
export const sessionRangeFrom = (
    bars: readonly { time: number; high: number; low: number }[],
    win: { start: number; end: number },
): SessionRange | null => {
    const inside = bars.filter(b => b.time >= win.start && b.time < win.end);
    // Under 80% coverage of a 5m tape is a hole, not a session.
    const expected = (win.end - win.start) / 300_000;
    if (inside.length < expected * 0.8) return null;
    return {
        ...win,
        high: Math.max(...inside.map(b => b.high)),
        low: Math.min(...inside.map(b => b.low)),
    };
};

export interface TriggerObservation {
    nowMs: number;
    /** Fresh mark for the trigger's symbol, when it has one. */
    mark?: number | null;
    /** The last CLOSED 5m bar for the trigger's symbol (open time, close). */
    close5m?: { time: number; close: number } | null;
    /** ATR(14) of the same closed 5m tape, for the close-clearance filter.
     *  Absent/null/0 is "no usable ATR": the confirmation falls back to the
     *  close rule alone rather than fabricating a distance. */
    atr5m?: number | null;
    /** Funding rate as a FRACTION (0.0005 = 0.05%), when read. */
    funding?: number | null;
    /** The last completed session range, for session_sweep. */
    range?: SessionRange | null;
    /** Resolved signals newer than state.seenUntil, oldest first. */
    resolutions?: { symbol: string; status: string; outcomeR?: number; at: number }[];
    /** The newest finished market scan, for market_scan. */
    scan?: MarketScanResult | null;
}

export interface TriggerFire {
    detail: string;
    /** The Windows banner, when the detail is too long for one. */
    banner?: { title: string; body: string; symbol?: string };
    /** Alert the trader, but do not spend a model turn on it. */
    quiet?: boolean;
}

/** Advance one trigger by one observation. Pure: returns the next state and
 *  the fire (if any); the caller persists and wakes the desk. */
export const stepTrigger = (
    t: StandingTrigger,
    obs: TriggerObservation,
): { state: TriggerState; fire: TriggerFire | null } => {
    const c = t.condition;
    const s = { ...t.state };
    const cooling = t.lastFiredAt !== undefined && obs.nowMs - t.lastFiredAt < TRIGGER_COOLDOWN_MS;
    switch (c.kind) {
        case 'price_cross': {
            const mode: CrossConfirm = c.confirm ?? DEFAULT_CROSS_CONFIRM;
            let px: number;
            if (mode !== 'touch') {
                const bar = obs.close5m;
                if (!bar || !Number.isFinite(bar.close)) return { state: s, fire: null };
                // One look per closed bar: the 15s clock re-reads the same bar.
                if (s.barTime !== undefined && bar.time <= s.barTime) return { state: s, fire: null };
                s.barTime = bar.time;
                px = bar.close;
            } else {
                if (typeof obs.mark !== 'number' || !Number.isFinite(obs.mark)) return { state: s, fire: null };
                px = obs.mark;
            }
            const raw: 'above' | 'below' = px >= c.level ? 'above' : 'below';
            let side = raw;
            if (mode === 'close2' || mode === 'retest') {
                // The confirmed side moves only when two consecutive closes agree.
                const lastRaw = s.lastCloseSide;
                s.lastCloseSide = raw;
                if (s.side !== undefined && raw !== s.side && lastRaw !== raw) side = s.side;
            }
            const prev = s.side;
            // ATR DEADBAND, BEFORE THE STATE MOVES. A close that flips the
            // confirmed side but only grazes the level has not been accepted —
            // and committing `s.side = side` here would swallow the genuine
            // breakout that comes next (the armed prev !== side transition
            // exists only once). Keep the old side so the trigger stays armed;
            // the next decisive close then fires normally.
            // Only the close-confirmed modes use the ATR deadband; `touch` has
            // its first-print rule and `retest` has its own band, and neither
            // should inherit this gate.
            const deadband = mode === 'close2' || mode === 'close';
            const usableAtr = deadband && typeof obs.atr5m === 'number' && Number.isFinite(obs.atr5m) && obs.atr5m > 0
                ? obs.atr5m : null;
            const beyond = c.side === 'above' ? px - c.level : c.level - px;
            const cleared = !deadband || usableAtr === null || beyond >= usableAtr * ATR_CLEARANCE_FRACTION;
            const grazing = !cleared && prev !== undefined && prev !== side && side === c.side;
            s.side = grazing ? prev : side;
            if (mode === 'retest') {
                const barTime = s.barTime as number;
                if (prev !== undefined && prev !== side && side === c.side) {
                    // The break arms the wait; it does not wake.
                    s.brokeAt = barTime;
                    s.retested = false;
                    return { state: s, fire: null };
                }
                if (s.brokeAt === undefined) return { state: s, fire: null };
                if (side !== c.side || barTime - s.brokeAt > RETEST_WINDOW_MS) {
                    // Failed break, or no retest-and-hold in time: drop it quietly.
                    s.brokeAt = undefined;
                    s.retested = undefined;
                    return { state: s, fire: null };
                }
                const awayPct = ((c.side === 'above' ? px - c.level : c.level - px) / c.level) * 100;
                if (awayPct <= RETEST_BAND_PCT) {
                    s.retested = true;
                    return { state: s, fire: null };
                }
                if (s.retested && !cooling) {
                    s.brokeAt = undefined;
                    s.retested = undefined;
                    return { state: s, fire: { detail: `${c.symbol} broke ${c.side} ${c.level}, retested it and closed away again (5m close ${px})` } };
                }
                return { state: s, fire: null };
            }
            // A close-confirmed cross must CLEAR the level, not graze it: a
            // shallow close is the chop the 62% whipsaw reading was made of.
            // `touch` keeps its own rule; `retest` has its band above. The
            // deadband already ran above, so `s.side` only reaches here when
            // the transition is genuine (or already confirmed).
            if (prev !== undefined && prev !== side && side === c.side && !cooling && cleared) {
                const clearance = usableAtr !== null ? `; cleared ${(beyond / usableAtr).toFixed(2)} ATR` : '';
                const how = mode === 'touch' ? `crossed ${c.side} ${c.level} (mark ${px})`
                    : mode === 'close2' ? `closed ${c.side} ${c.level} twice in a row (5m close ${px}${clearance}); a retest of the level is expected after a break, so judge acceptance by closes, not this wake`
                        : `closed ${c.side} ${c.level} (5m close ${px}${clearance})`;
                return { state: s, fire: { detail: `${c.symbol} ${how}` } };
            }
            return { state: s, fire: null };
        }
        case 'funding': {
            if (typeof obs.funding !== 'number' || !Number.isFinite(obs.funding)) return { state: s, fire: null };
            const pct = obs.funding * 100;
            const over = Math.abs(pct) >= c.thresholdPct;
            const prev = s.over;
            s.over = over;
            if (prev === false && over && !cooling) {
                return { state: s, fire: { detail: `${c.symbol} funding is ${pct.toFixed(4)}%, past the ±${c.thresholdPct}% line` } };
            }
            return { state: s, fire: null };
        }
        case 'session_open': {
            const bucket = classifyUtcSession(obs.nowMs);
            const prev = s.bucket;
            s.bucket = bucket;
            if (prev !== undefined && prev !== bucket && bucket === c.session) {
                return { state: s, fire: { detail: `the ${c.session} session just opened` } };
            }
            return { state: s, fire: null };
        }
        case 'session_sweep': {
            const r = obs.range;
            if (!r || typeof obs.mark !== 'number' || !Number.isFinite(obs.mark)) return { state: s, fire: null };
            if (s.sweptFor === r.start) return { state: s, fire: null };
            const beyond = c.side === 'low' ? obs.mark < r.low : obs.mark > r.high;
            if (s.sweptFor === undefined && s.side === undefined) {
                // First look at this instance: if price is ALREADY beyond, the
                // sweep happened before anyone watched — record it, do not fire.
                s.side = beyond ? (c.side === 'low' ? 'below' : 'above') : (c.side === 'low' ? 'above' : 'below');
                if (beyond) s.sweptFor = r.start;
                return { state: s, fire: null };
            }
            if (!beyond) return { state: s, fire: null };
            s.sweptFor = r.start;
            const lvl = c.side === 'low' ? r.low : r.high;
            // The replay (benchmarks.md, sweep check, two windows): a sweep alone
            // showed no reversal edge over 4h, so the wake says what it is not.
            return { state: s, fire: { detail: `${c.symbol} swept the ${c.session} ${c.side} (${lvl}); mark ${obs.mark}. A sweep alone has shown no reversal edge on the replay; call a reversal only on its own evidence (a reclaim close, structure)` } };
        }
        case 'signal_resolved': {
            const fresh = (obs.resolutions ?? []).filter(r => r.at > (s.seenUntil ?? t.createdAt)
                && (!c.symbol || r.symbol === c.symbol));
            const newest = Math.max(s.seenUntil ?? t.createdAt, ...(obs.resolutions ?? []).map(r => r.at));
            s.seenUntil = newest;
            if (fresh.length === 0) return { state: s, fire: null };
            const lines = fresh.slice(-5).map(r => `${r.symbol} ${r.status}${typeof r.outcomeR === 'number' ? ` ${r.outcomeR >= 0 ? '+' : ''}${r.outcomeR.toFixed(2)}R` : ''}`);
            return { state: s, fire: { detail: `${fresh.length} signal(s) resolved: ${lines.join('; ')}` } };
        }
        case 'market_scan': {
            // Not an edge like the others: a setup that is live when the watch
            // starts is what the trader asked to hear about. One look per scan.
            const r = obs.scan;
            if (!r || r.at === s.scan?.at) return { state: s, fire: null };
            s.scan = { bar: r.bar, at: r.at, listed: r.listed, read: r.read, found: r.setups.length };
            const { picked, rest, said } = pickAlerts(r.setups, s.said ?? {}, obs.nowMs);
            s.said = said;
            if (picked.length === 0) return { state: s, fire: null };
            const quiet = s.wokeAt !== undefined && obs.nowMs - s.wokeAt < TRIGGER_COOLDOWN_MS;
            if (!quiet) s.wokeAt = obs.nowMs;
            return {
                state: s,
                fire: {
                    quiet,
                    detail: `the ${c.interval} scan of ${r.read} of ${r.listed} USDT perps found ${picked.length + rest.length} setup(s) to check: ${picked.map(describeSetup).join(' | ')}${rest.length > 0 ? ` | also ${rest.map(r => `${r.symbol} ${r.side}`).join(', ')}` : ''}. `
                        + 'These passed the shortlist, which has shown no edge after fees on its own; read each with the signal procedure and say trade or wait',
                    banner: alertBanner(picked, rest.length, c.interval),
                },
            };
        }
        case 'before_commit':
            return { state: s, fire: null };
    }
};

export const describeTriggerCondition = (c: TriggerCondition): string => {
    switch (c.kind) {
        case 'price_cross': return c.confirm === 'touch'
            ? `${c.symbol} trades ${c.side} ${c.level} (first touch)`
            : c.confirm === 'close'
                ? `${c.symbol} closes a 5m bar ${c.side} ${c.level}`
                : c.confirm === 'retest'
                    ? `${c.symbol} breaks ${c.side} ${c.level}, retests it and closes away again`
                    : `${c.symbol} closes two 5m bars in a row ${c.side} ${c.level}`;
        case 'funding': return `${c.symbol} funding goes past ±${c.thresholdPct}%`;
        case 'session_open': return `the ${c.session} session opens${c.symbol ? ` (${c.symbol})` : ''}`;
        case 'session_sweep': return `${c.symbol} sweeps the ${c.session} ${c.side}`;
        case 'signal_resolved': return `a signal resolves${c.symbol ? ` on ${c.symbol}` : ''}`;
        case 'market_scan': return `a ${c.interval} candle closes and any USDT perp has a tradable ${c.side ?? 'long or short'} setup (score ${c.minScore}+, over $${Math.round(c.minVolumeUsd / 1e6)}M a day)`;
        case 'before_commit': return `before any emit_signal/present_trade, ${c.requireTool} has run this turn`;
    }
};

const clock = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** What the last market scan covered. A scan that could not see the market
 *  must never read as "nothing found". */
export const describeScan = (scan: TriggerState['scan']): string => {
    if (!scan) return 'first scan still running (about 2 minutes)';
    if (isBlind(scan)) return `last scan at ${clock(scan.at)} could only read ${scan.read} of ${scan.listed} coins, so its result is unknown`;
    return `last scan ${clock(scan.at)}: read ${scan.read} of ${scan.listed} coins, ${scan.found} passed`;
};

export const describeTrigger = (t: StandingTrigger, nowMs = Date.now()): string => {
    const days = Math.max(0, Math.ceil((t.expiresAt - nowMs) / 86_400_000));
    return `${t.id}: WHENEVER ${describeTriggerCondition(t.condition)} → "${t.instruction}" (fired ${t.fires}×, ${days}d left)`
        + (t.condition.kind === 'market_scan' ? `; ${describeScan(t.state.scan)}` : '')
        + (t.lastFire && t.lastFiredAt ? `; last fired ${clock(t.lastFiredAt)}: ${t.lastFire}` : '');
};

/** Validate the model's create arguments into a condition, or say what is
 *  missing — the receipt shows the reason. */
export const parseTriggerCondition = (args: Record<string, unknown>): { ok: true; condition: TriggerCondition } | { ok: false; error: string } => {
    const kind = String(args.kind ?? '');
    const sym = normaliseTriggerSymbol(String(args.symbol ?? ''));
    const session = String(args.session ?? '') as TriggerSession;
    const validSession = session === 'Asia' || session === 'London' || session === 'NewYork';
    switch (kind) {
        case 'price_cross': {
            const level = Number(args.level);
            const side = args.side === 'above' || args.side === 'below' ? args.side : null;
            if (!sym || !(level > 0) || !side) return { ok: false, error: 'price_cross needs symbol, level > 0 and side above|below' };
            const confirm: CrossConfirm = args.confirm === 'touch' || args.confirm === 'close' || args.confirm === 'retest'
                ? args.confirm : DEFAULT_CROSS_CONFIRM;
            return { ok: true, condition: { kind, symbol: sym, level, side, confirm } };
        }
        case 'funding': {
            const thresholdPct = Math.abs(Number(args.threshold_pct));
            if (!sym || !(thresholdPct > 0) || thresholdPct > 1) return { ok: false, error: 'funding needs symbol and threshold_pct in percent (0 < x ≤ 1, e.g. 0.05)' };
            return { ok: true, condition: { kind, symbol: sym, thresholdPct } };
        }
        case 'session_open':
            if (!validSession) return { ok: false, error: 'session_open needs session Asia|London|NewYork' };
            return { ok: true, condition: { kind, session, ...(sym ? { symbol: sym } : {}) } };
        case 'session_sweep': {
            const side = args.side === 'high' || args.side === 'low' ? args.side : null;
            if (!sym || !validSession || !side) return { ok: false, error: 'session_sweep needs symbol, session Asia|London|NewYork and side high|low' };
            return { ok: true, condition: { kind, symbol: sym, session, side } };
        }
        case 'signal_resolved':
            return { ok: true, condition: { kind, ...(sym ? { symbol: sym } : {}) } };
        case 'market_scan': {
            const interval = (args.interval ?? '1h') as MarketScanInterval;
            if (!MARKET_SCAN_INTERVALS.includes(interval)) return { ok: false, error: `market_scan interval must be one of: ${MARKET_SCAN_INTERVALS.join(', ')}` };
            const side = args.side === 'long' || args.side === 'short' ? args.side : null;
            const score = Number(args.min_score ?? DEFAULT_MIN_SCORE);
            const volume = Number(args.min_volume_musd ?? DEFAULT_MIN_VOLUME_USD / 1e6) * 1e6;
            if (!(score >= 3 && score <= 20) || !(volume >= 0)) return { ok: false, error: 'market_scan needs min_score 3 to 20 and min_volume_musd 0 or more' };
            return { ok: true, condition: { kind, interval, ...(side ? { side } : {}), minScore: score, minVolumeUsd: volume } };
        }
        case 'before_commit': {
            const requireTool = String(args.require_tool ?? '').trim();
            if (!BEFORE_COMMIT_TOOLS.includes(requireTool)) return { ok: false, error: `before_commit needs require_tool, one of: ${BEFORE_COMMIT_TOOLS.join(', ')}` };
            return { ok: true, condition: { kind, requireTool } };
        }
        default:
            return { ok: false, error: 'kind must be price_cross | funding | session_open | session_sweep | signal_resolved | market_scan | before_commit' };
    }
};
