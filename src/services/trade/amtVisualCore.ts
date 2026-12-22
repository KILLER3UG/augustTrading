/**
 * amtVisualCore — pure, DOM-free parser for the AMT Auction Audit inline
 * visual card (`amt_auction_snapshot` / `august_offline_amt_snapshot`).
 *
 * Reads the deterministic `august_offline_amt_snapshot` JSON (HANDOFF D1
 * schema; field map in `docs/AMT_MASTER_PLAYBOOK.md` §11). Nothing is
 * invented: a missing or null feed stays null and is named in `missingFeeds`.
 *
 * Zero React, DOM, `window`, `localStorage`, or network imports
 * (`check:boundaries`).
 */

import { isRecord, type UnknownRecord } from '../../utils/isRecord';
import { parseMcpToolName } from '../../utils/mcpClientCore';

export type AmtAction = 'WAIT' | 'WATCH' | 'LONG_SETUP' | 'SHORT_SETUP' | 'PAUSE_TRADING';

export type AmtScenarioId = 'breakout_retest' | 'shakeout' | 'hvn_chop' | 'breakdown';

/** The tool names the AMT snapshot is stored under. MCP-prefixed names
 *  (`mcp__<server>__<slug>`) whose trailing slug is one of these are accepted
 *  too, because the desk stores MCP calls under their prefixed name. */
export const AMT_TOOL_NAMES: readonly string[] = [
    'amt_auction_snapshot',
    'august_offline_amt_snapshot',
];

/** The fixed branch id order: every read carries all four, never a binary call. */
export const AMT_SCENARIO_ORDER: readonly AmtScenarioId[] = [
    'breakout_retest',
    'shakeout',
    'hvn_chop',
    'breakdown',
];

export interface AmtLevels {
    val: number;
    poc: number;
    vah: number;
}

/** Value Area bar positions, each a 0..1 fraction of the range spanning every
 *  level the bar draws: `levels.val`, `levels.poc`, `levels.vah`, `price` and
 *  the non-null `next_hvn_level` / `next_lvn_zone` edges (`min`/`max` are that
 *  range in price units, so every plotted level is inside it and none is
 *  clamped to a bar edge). `*Frac` fields are null when the payload omitted the
 *  underlying level. */
export interface AmtValueBar {
    min: number;
    max: number;
    valFrac: number;
    pocFrac: number;
    vahFrac: number;
    priceFrac: number;
    hvnFrac: number | null;
    lvnStartFrac: number | null;
    lvnEndFrac: number | null;
}

export interface AmtScenario {
    id: AmtScenarioId;
    label: string;
    rule: string;
    active: boolean;
}

export interface AmtStreak {
    consecutiveWins: number | null;
    consecutiveLosses: number | null;
}

export interface AmtVisualModel {
    kind: 'amt_snapshot';
    toolCallId: string;
    symbol: string;
    session: string | null;
    action: AmtAction;
    zone: string | null;
    levels: AmtLevels;
    price: number;
    valueBar: AmtValueBar;
    /** `next_hvn_level` — the HVN magnet. */
    hvn: number | null;
    /** `next_lvn_zone` [lo, hi] — the LVN air pocket. */
    lvnZone: [number, number] | null;
    effortResult: string | null;
    vsaTier: string | null;
    deltaSign: string | null;
    step1: boolean | null;
    step2: boolean | null;
    distanceFromValAtr: number | null;
    btcState: string | null;
    coinVsBtcRs: string | null;
    streak: AmtStreak | null;
    missingFeeds: string[];
    /** Optional snapshot `event` (`val_sweep_reclaimed`, `vah_sweep_rejected`,
     *  `poc_retest`, `breakout_lvn`, `none`). */
    event: string | null;
    moveClassification: string | null;
    vaOverlapPct: number | null;
    /** Null feeds kept exactly as read (`null` when absent or null). */
    btcDominancePct: number | null;
    btcDominanceTrend: string | null;
    totalMcapTrend: string | null;
    liquidationImbalance: number | null;
    /** True when `btc_dominance_pct`, `btc_dominance_trend` or
     *  `total_mcap_trend` is null: the regime leg is `WAIT` (playbook §6),
     *  never assumed. */
    dominanceLegWait: boolean;
    scenarios: AmtScenario[];
    summary: string;
    rawText: string;
}

const ACTIONS: readonly AmtAction[] = ['WAIT', 'WATCH', 'LONG_SETUP', 'SHORT_SETUP', 'PAUSE_TRADING'];

const SCENARIO_LABELS: Record<AmtScenarioId, string> = {
    breakout_retest: 'Breakout / Retest',
    shakeout: 'Shakeout',
    hvn_chop: 'Chop / no setup',
    breakdown: 'Breakdown',
};

/** Default branch rules, read from `docs/AMT_MASTER_PLAYBOOK.md` §5. Used
 *  when the payload carries no well-formed `scenarios` array of its own. */
const SCENARIO_RULES: Record<AmtScenarioId, string> = {
    breakout_retest: 'If the trigger TF accepts beyond VAH (VAL for a short) and the retest holds with confirming delta, then continuation in the accepted direction.',
    shakeout: 'If VAL is swept and reclaimed fast (VAH for a short), then a reversal entry with the stop strictly beyond the sweep.',
    hvn_chop: 'If price is trapped inside the HVN with high VA overlap and no delta edge, then SKIP_DEAD_ZONE — 50/50, no trade.',
    breakdown: 'If the trigger TF accepts below VAL against a long (above VAH against a short), then INVALIDATE_BIAS — hard stop, never widen SL.',
};

/** The feeds that are null today by design (no paid feed connected). */
const NULLABLE_FEEDS = [
    'btc_dominance_pct',
    'btc_dominance_trend',
    'total_mcap_trend',
    'liquidation_imbalance',
] as const;

const strOrNull = (v: unknown): string | null =>
    typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;

const numOrNull = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;

const boolOrNull = (v: unknown): boolean | null =>
    typeof v === 'boolean' ? v : null;

const parseJsonObject = (text: string): UnknownRecord | null => {
    if (typeof text !== 'string') return null;
    const trimmed = text.trim();
    if (!trimmed) return null;
    try {
        const parsed: unknown = JSON.parse(trimmed);
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
};

const parseLvnZone = (v: unknown): [number, number] | null => {
    if (!Array.isArray(v) || v.length < 2) return null;
    const lo = numOrNull(v[0]);
    const hi = numOrNull(v[1]);
    if (lo === null || hi === null) return null;
    return lo <= hi ? [lo, hi] : [hi, lo];
};

/** True when `name` is one of the two AMT snapshot tool names, bare or under
 *  the `mcp__<server>__<tool>` prefix the MCP bridge uses. */
export const isAmtToolPayloadName = (name: string): boolean => {
    if (AMT_TOOL_NAMES.includes(name)) return true;
    const parsed = parseMcpToolName(name);
    return parsed !== null && AMT_TOOL_NAMES.includes(parsed.toolSlug);
};

/** Position of `value` on the bar as a 0..1 fraction of [min, max] (the
 *  range includes every plotted level, so the clamp is a float guard only). */
const fractionOf = (value: number, min: number, max: number): number => {
    const span = max - min;
    if (!(span > 0)) return 0;
    const f = (value - min) / span;
    return Math.min(1, Math.max(0, Math.round(f * 10000) / 10000));
};

/**
 * Deterministic branch activation, read straight off the snapshot:
 * 1. An explicit `event` names the branch and only it is active:
 *    `val_sweep_reclaimed` / `vah_sweep_rejected` -> `shakeout`,
 *    `breakout_lvn` / `poc_retest` -> `breakout_retest`,
 *    `breakdown` -> `breakdown`.
 * 2. Otherwise (`event: none` or absent), mirrored for both sides of value:
 *    `discount` or `premium` + `absorption` / `exhaustion` -> `shakeout`;
 *    `premium` + `continuation` + positive delta -> `breakout_retest`;
 *    `discount` + `continuation` + negative delta -> `breakdown`.
 * 3. Everything else (equilibrium, neutral effort, no confirming delta) ->
 *    `hvn_chop`, the honest no-trade branch.
 * Exactly one branch is active for any snapshot.
 */
export const deriveAmtScenarios = (input: {
    event: string | null;
    zone: string | null;
    effortResult: string | null;
    deltaSign: string | null;
}): Record<AmtScenarioId, boolean> => {
    const event = (input.event ?? '').toLowerCase();
    const zone = (input.zone ?? '').toLowerCase();
    const effort = (input.effortResult ?? '').toLowerCase();
    const delta = (input.deltaSign ?? '').toLowerCase();

    const explicit: AmtScenarioId | null =
        event === 'val_sweep_reclaimed' || event === 'vah_sweep_rejected' ? 'shakeout'
            : event === 'breakout_lvn' || event === 'poc_retest' ? 'breakout_retest'
                : event === 'breakdown' ? 'breakdown'
                    : null;

    if (explicit) {
        return {
            breakout_retest: explicit === 'breakout_retest',
            shakeout: explicit === 'shakeout',
            hvn_chop: false,
            breakdown: explicit === 'breakdown',
        };
    }

    const shakeout = (zone === 'discount' || zone === 'premium')
        && (effort === 'absorption' || effort === 'exhaustion');
    const breakout = zone === 'premium' && effort === 'continuation' && delta === 'positive';
    const breakdown = zone === 'discount' && effort === 'continuation' && delta === 'negative';
    const hvnChop = !shakeout && !breakout && !breakdown;
    return {
        breakout_retest: breakout,
        shakeout,
        hvn_chop: hvnChop,
        breakdown,
    };
};

/**
 * Deterministic action fallback used ONLY when the payload carries no valid
 * `action` string (HANDOFF's base schema omits it). Mirrors
 * `docs/AMT_MASTER_PLAYBOOK.md` §3 and §9:
 *   - 3 consecutive wins or losses on either side -> `PAUSE_TRADING`;
 *   - step 1 true -> `WATCH`, even with step 2 true: only the detector sees the
 *     BTC filter, the bracket and the 4h structure, so a setup is never inferred;
 *   - otherwise -> `WAIT`.
 * A valid `action` supplied by the payload is trusted verbatim, never
 * recomputed.
 */
export const deriveAmtAction = (input: {
    step1: boolean | null;
    streak: AmtStreak | null;
}): AmtAction => {
    const wins = input.streak?.consecutiveWins ?? 0;
    const losses = input.streak?.consecutiveLosses ?? 0;
    if (wins >= 3 || losses >= 3) return 'PAUSE_TRADING';
    return input.step1 === true ? 'WATCH' : 'WAIT';
};

/**
 * Parse the optional `scenarios` array in the payload. It is preferred only
 * when it is well-formed: an array whose objects cover all four fixed ids and
 * give each a non-empty `rule` (or `if`, optionally joined with `then`).
 * A partial or malformed array falls back to the fixed defaults.
 */
const parseScenarios = (
    raw: unknown,
    derived: Record<AmtScenarioId, boolean>,
): AmtScenario[] => {
    const given = new Map<AmtScenarioId, { label: string | null; rule: string | null; active: boolean | null }>();
    if (Array.isArray(raw)) {
        for (const item of raw) {
            if (!isRecord(item)) continue;
            const id = strOrNull(item.id);
            if (!id || !(AMT_SCENARIO_ORDER as readonly string[]).includes(id)) continue;
            const ifText = strOrNull(item.if);
            const thenText = strOrNull(item.then);
            const rule = strOrNull(item.rule)
                ?? (ifText ? (thenText ? `${ifText} → ${thenText}` : ifText) : null);
            given.set(id as AmtScenarioId, {
                label: strOrNull(item.label),
                rule,
                active: boolOrNull(item.active),
            });
        }
    }
    const wellFormed = AMT_SCENARIO_ORDER.every(id => (given.get(id)?.rule ?? '').length > 0);
    return AMT_SCENARIO_ORDER.map(id => {
        const item = wellFormed ? given.get(id) : undefined;
        return {
            id,
            label: item?.label ?? SCENARIO_LABELS[id],
            rule: item?.rule ?? SCENARIO_RULES[id],
            active: item?.active ?? derived[id],
        };
    });
};

/** `missing_feeds` from the payload, plus every nullable feed that came back
 *  null and was not already listed (a null feed is always named, never
 *  silently treated as present). Non-array values and blank entries are
 *  ignored. */
const parseMissingFeeds = (obj: UnknownRecord): string[] => {
    const out: string[] = [];
    if (Array.isArray(obj.missing_feeds)) {
        for (const item of obj.missing_feeds) {
            const name = strOrNull(item);
            if (name && !out.includes(name)) out.push(name);
        }
    }
    for (const key of NULLABLE_FEEDS) {
        if ((obj[key] === null || obj[key] === undefined) && !out.includes(key)) out.push(key);
    }
    return out;
};

/**
 * Parse an AMT snapshot payload into the inline card model.
 *
 * Returns null when `text` is not a JSON object, or when a core field is
 * missing or malformed: `asset` (or `symbol`), a positive `price`, and
 * `levels.val` / `levels.poc` / `levels.vah` as positive numbers ordered
 * `val <= poc <= vah`. Every other field is optional and stays null when
 * absent.
 */
export const parseAmtVisual = (toolCallId: string, text: string): AmtVisualModel | null => {
    const obj = parseJsonObject(text);
    if (!obj) return null;

    const symbol = (strOrNull(obj.asset) ?? strOrNull(obj.symbol) ?? '').toUpperCase();
    const price = numOrNull(obj.price);
    const rawLevels = isRecord(obj.levels) ? obj.levels : null;
    if (!symbol || price === null || price <= 0 || !rawLevels) return null;
    const val = numOrNull(rawLevels.val);
    const poc = numOrNull(rawLevels.poc);
    const vah = numOrNull(rawLevels.vah);
    if (val === null || poc === null || vah === null) return null;
    if (!(val > 0 && poc > 0 && vah > 0) || !(val <= poc && poc <= vah)) return null;

    const levels: AmtLevels = { val, poc, vah };
    const lvnZone = parseLvnZone(obj.next_lvn_zone);
    const hvn = numOrNull(obj.next_hvn_level);
    const min = Math.min(val, poc, vah, price, ...(hvn === null ? [] : [hvn]), ...(lvnZone ?? []));
    const max = Math.max(val, poc, vah, price, ...(hvn === null ? [] : [hvn]), ...(lvnZone ?? []));
    const valueBar: AmtValueBar = {
        min,
        max,
        valFrac: fractionOf(val, min, max),
        pocFrac: fractionOf(poc, min, max),
        vahFrac: fractionOf(vah, min, max),
        priceFrac: fractionOf(price, min, max),
        hvnFrac: hvn === null ? null : fractionOf(hvn, min, max),
        lvnStartFrac: lvnZone ? fractionOf(lvnZone[0], min, max) : null,
        lvnEndFrac: lvnZone ? fractionOf(lvnZone[1], min, max) : null,
    };

    const session = strOrNull(obj.session);
    const zone = strOrNull(obj.zone);
    const effortResult = strOrNull(obj.effort_result);
    const vsaTier = strOrNull(obj.vsa_tier);
    const deltaSign = strOrNull(obj.delta_sign);
    const step1 = boolOrNull(obj.entry_gate_step1_anomaly);
    const step2 = boolOrNull(obj.entry_gate_step2_confirm);
    const distanceFromValAtr = numOrNull(obj.distance_from_val_atr);
    const btcState = strOrNull(obj.btc_state);
    const coinVsBtcRs = strOrNull(obj.coin_vs_btc_rs);
    const event = strOrNull(obj.event);
    const moveClassification = strOrNull(obj.move_classification);
    const vaOverlapPct = numOrNull(obj.va_overlap_pct);

    const rawStreak = isRecord(obj.streak_state)
        ? obj.streak_state
        : (isRecord(obj.streak) ? obj.streak : null);
    const streak: AmtStreak | null = rawStreak
        ? {
            consecutiveWins: numOrNull(rawStreak.consecutive_wins),
            consecutiveLosses: numOrNull(rawStreak.consecutive_losses),
        }
        : null;

    const btcDominancePct = numOrNull(obj.btc_dominance_pct);
    const btcDominanceTrend = strOrNull(obj.btc_dominance_trend);
    const totalMcapTrend = strOrNull(obj.total_mcap_trend);
    const liquidationImbalance = numOrNull(obj.liquidation_imbalance);
    const dominanceLegWait = btcDominancePct === null
        || btcDominanceTrend === null
        || totalMcapTrend === null;

    const missingFeeds = parseMissingFeeds(obj);

    const actionRaw = strOrNull(obj.action);
    const actionUpper = actionRaw === null ? null : actionRaw.toUpperCase();
    const action: AmtAction = actionUpper !== null && (ACTIONS as readonly string[]).includes(actionUpper)
        ? (actionUpper as AmtAction)
        : deriveAmtAction({ step1, streak });

    const derived = deriveAmtScenarios({ event, zone, effortResult, deltaSign });
    const scenarios = parseScenarios(obj.scenarios, derived);

    const summary = strOrNull(obj.summary)
        ?? `${symbol} ${zone ?? 'zone n/a'} · ${action} · Effort ${effortResult ?? 'n/a'} · VA ${val} / ${poc} / ${vah}`;

    return {
        kind: 'amt_snapshot',
        toolCallId,
        symbol,
        session,
        action,
        zone,
        levels,
        price,
        valueBar,
        hvn,
        lvnZone,
        effortResult,
        vsaTier,
        deltaSign,
        step1,
        step2,
        distanceFromValAtr,
        btcState,
        coinVsBtcRs,
        streak,
        missingFeeds,
        event,
        moveClassification,
        vaOverlapPct,
        btcDominancePct,
        btcDominanceTrend,
        totalMcapTrend,
        liquidationImbalance,
        dominanceLegWait,
        scenarios,
        summary,
        rawText: text,
    };
};
