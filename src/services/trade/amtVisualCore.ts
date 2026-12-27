/**
 * Reads the result of the auction snapshot (`amt_auction_snapshot`) for its card in the chat. The fields are explained
 * in docs/AMT_MASTER_PLAYBOOK.md §11. Nothing is made up: missing data stays null and is listed in `missingFeeds`.
 */

import { isRecord, type UnknownRecord } from '../../utils/isRecord';
import { parseMcpToolName } from '../../utils/mcpClientCore';

export type AmtAction = 'WAIT' | 'WATCH' | 'LONG_SETUP' | 'SHORT_SETUP' | 'PAUSE_TRADING';

export type AmtScenarioId = 'breakout_retest' | 'shakeout' | 'hvn_chop' | 'breakdown';

/** The names of the tool. A name with an MCP prefix (`mcp__<server>__…`) counts too. */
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

/**
 * Where the levels and the price are on the bar, from 0 to 1. The range covers everything that is drawn. Null when a
 * level is missing.
 */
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
    /** What just happened, for example `val_sweep_reclaimed`. */
    event: string | null;
    moveClassification: string | null;
    vaOverlapPct: number | null;
    /** Null feeds kept exactly as read (`null` when absent or null). */
    btcDominancePct: number | null;
    btcDominanceTrend: string | null;
    totalMcapTrend: string | null;
    liquidationImbalance: number | null;
    /** True when Bitcoin's dominance or the total market value is missing. Then this part says `WAIT`. */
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

/** The default rules (playbook §5), for a snapshot without its own. */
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

/** Is this the snapshot tool, with or without the MCP prefix? */
export const isAmtToolPayloadName = (name: string): boolean => {
    if (AMT_TOOL_NAMES.includes(name)) return true;
    const parsed = parseMcpToolName(name);
    return parsed !== null && AMT_TOOL_NAMES.includes(parsed.toolSlug);
};

/** The place of a value on the bar, from 0 to 1. */
const fractionOf = (value: number, min: number, max: number): number => {
    const span = max - min;
    if (!(span > 0)) return 0;
    const f = (value - min) / span;
    return Math.min(1, Math.max(0, Math.round(f * 10000) / 10000));
};

/**
 * Which of the four cases fits; always exactly one:
 * - An `event` decides alone: a sweep → `shakeout`, a breakout or retest → `breakout_retest`, `breakdown` →
 * `breakdown`.
 * - Price outside value and buyers or sellers are absorbed or tired → `shakeout`.
 * - Price outside value and the move goes on, with delta in the same direction → `breakout_retest` above, `breakdown`
 * below.
 * - Everything else → `hvn_chop`, no trade.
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
 * What to do, only when the snapshot doesn't say (playbook §3 and §9): three wins or losses in a row → `PAUSE_TRADING`;
 * the first step is met → `WATCH`; otherwise `WAIT`. It never says that a trade is ready, because this code can't see
 * everything that is needed for that.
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

/** The snapshot's own cases, only if all four are there and each has a rule. Otherwise the defaults. */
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

/** The missing data the snapshot names, plus every field that is null. */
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
 * Turns the result into the card. Null when it isn't JSON, or when the coin, a price above zero or the three levels
 * (`val <= poc <= vah`) are missing. Everything else can be missing.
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
