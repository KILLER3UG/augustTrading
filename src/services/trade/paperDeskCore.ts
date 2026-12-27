/**
 * Reads the status of the paper trading desk for its card in Settings. `quant/paper_desk.py` writes the file, the Rust
 * side (`src-tauri/src/commands/paper_desk.rs`) loads it, and the app never runs Python. A missing number stays `null`,
 * never 0. If it isn't a status at all, the card shows nothing.
 */

import { isRecord } from '../../utils/isRecord';

/** The four tracked curves, in the desk's own order. */
export const PAPER_DESK_CURVE_IDS = ['pure_taker', 'maker_sim', 'cloud_veto', 'v3_overlay'] as const;

export type PaperDeskCurveId = typeof PAPER_DESK_CURVE_IDS[number];

export const PAPER_DESK_CURVE_LABELS: Record<PaperDeskCurveId, string> = {
    pure_taker: 'Pure taker',
    maker_sim: 'Maker sim',
    cloud_veto: 'Cloud veto',
    v3_overlay: 'V3 overlay',
};

/** `GRADUATION_TARGET_DAYS` in `quant/paper_desk.py`, used only when the
 *  payload omits `graduation_gate.target_days`. */
export const PAPER_DESK_GRADUATION_TARGET_DAYS = 60;

export type PaperDeskCheckState = 'pass' | 'fail' | 'unknown';

export interface PaperDeskCurve {
    id: PaperDeskCurveId;
    label: string;
    days: number | null;
    equity: number | null;
    totalReturnPct: number | null;
    maxDrawdownPct: number | null;
    sharpe: number | null;
    btcBeta: number | null;
    latestDayUtc: string | null;
}

export interface PaperDeskGraduationCheck {
    id: 'days' | 'hedge' | 'slippage' | 'btc_beta';
    label: string;
    state: PaperDeskCheckState;
}

export interface PaperDeskGraduation {
    daysLive: number | null;
    targetDays: number;
    /** `daysLive / targetDays` clamped to 0..1 for the days-live bar; null when daysLive is missing. */
    daysProgress: number | null;
    daysOk: boolean | null;
    unhedgedViolations: number | null;
    avgTakerSlippageBps: number | null;
    modeledSlippageBps: number | null;
    btcBeta: number | null;
    checks: PaperDeskGraduationCheck[];
    readyForSmallLiveCapital: boolean | null;
}

export interface PaperDeskVetoAudit {
    totalVetoes: number | null;
    evaluated1d: number | null;
    evaluated7d: number | null;
    /** Positive = the veto avoided a loss; negative = the vetoed trade would have made money. */
    valueSaved1dPct: number | null;
    valueSaved7dPct: number | null;
}

export interface PaperDeskBasketLeg {
    symbol: string;
    /** Signed target weight, as a fraction of equity (e.g. 0.15 = +15%). */
    weight: number;
    lastMarkPx: number | null;
}

export interface PaperDeskBasket {
    /** Which curve's positions were read (`pure_taker` when it has rows, else the first curve that does). */
    curve: PaperDeskCurveId | null;
    longs: PaperDeskBasketLeg[];
    shorts: PaperDeskBasketLeg[];
}

export interface PaperDeskModel {
    initialized: boolean;
    engine: string | null;
    message: string | null;
    curves: PaperDeskCurve[];
    graduation: PaperDeskGraduation;
    veto: PaperDeskVetoAudit;
    basket: PaperDeskBasket;
    generatedUtc: string | null;
}

const numOrNull = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;

const strOrNull = (value: unknown): string | null =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

const boolOrNull = (value: unknown): boolean | null =>
    typeof value === 'boolean' ? value : null;

const stateOf = (value: boolean | null): PaperDeskCheckState =>
    value === null ? 'unknown' : value ? 'pass' : 'fail';

/** With a count of 0 or none, the value is only a placeholder. */
const measured = (count: number | null, value: number | null): number | null =>
    count === null || count === 0 ? null : value;

const parseCurve = (id: PaperDeskCurveId, raw: unknown): PaperDeskCurve => {
    const obj = isRecord(raw) ? raw : {};
    const days = numOrNull(obj.days);
    return {
        id,
        label: PAPER_DESK_CURVE_LABELS[id],
        days,
        equity: measured(days, numOrNull(obj.equity)),
        totalReturnPct: measured(days, numOrNull(obj.total_return_pct)),
        maxDrawdownPct: measured(days, numOrNull(obj.max_dd_pct)),
        sharpe: numOrNull(obj.sharpe),
        btcBeta: numOrNull(obj.btc_beta),
        latestDayUtc: strOrNull(obj.latest_day_utc),
    };
};

const parseGraduation = (
    raw: unknown,
    telemetry: unknown,
    curves: Readonly<Record<PaperDeskCurveId, PaperDeskCurve>>,
): PaperDeskGraduation => {
    const obj = isRecord(raw) ? raw : {};
    const daysLive = numOrNull(obj.days_live);
    const rawTarget = numOrNull(obj.target_days);
    const targetDays = rawTarget !== null && rawTarget > 0 ? rawTarget : PAPER_DESK_GRADUATION_TARGET_DAYS;
    const daysProgress = daysLive === null ? null : Math.min(1, Math.max(0, daysLive / targetDays));
    const takerFills = isRecord(telemetry) ? numOrNull(telemetry.taker_trades_count) : null;
    const unhedgedViolations = measured(daysLive, numOrNull(obj.unhedged_violations));
    const avgTakerSlippageBps = measured(takerFills, numOrNull(obj.avg_taker_slippage_bps));
    const modeledSlippageBps = numOrNull(obj.modeled_slippage_bps);
    const btcBeta = curves.pure_taker.btcBeta ?? numOrNull(obj.btc_beta);

    const daysOk = boolOrNull(obj.days_ok)
        ?? (daysLive === null ? null : daysLive >= targetDays);
    // The writer passes both of these when there is nothing to measure.
    const slippageOk = avgTakerSlippageBps === null ? null : boolOrNull(obj.slippage_within_5bps);
    const btcBetaOk = btcBeta === null ? null : boolOrNull(obj.btc_beta_ok);
    const hedgeOk = unhedgedViolations === null ? null : unhedgedViolations <= 0;

    return {
        daysLive,
        targetDays,
        daysProgress,
        daysOk,
        unhedgedViolations,
        avgTakerSlippageBps,
        modeledSlippageBps,
        btcBeta,
        checks: [
            { id: 'days', label: 'Days live at target', state: stateOf(daysOk) },
            { id: 'hedge', label: 'No unhedged exposure', state: stateOf(hedgeOk) },
            { id: 'slippage', label: 'Slippage within 5 bps of model', state: stateOf(slippageOk) },
            { id: 'btc_beta', label: 'BTC beta within ±0.25', state: stateOf(btcBetaOk) },
        ],
        readyForSmallLiveCapital: boolOrNull(obj.ready_for_small_live_capital),
    };
};

const parseVetoAudit = (raw: unknown): PaperDeskVetoAudit => {
    const obj = isRecord(raw) ? raw : {};
    const evaluated1d = numOrNull(obj.evaluated_1d);
    const evaluated7d = numOrNull(obj.evaluated_7d);
    return {
        totalVetoes: numOrNull(obj.total_vetoes),
        evaluated1d,
        evaluated7d,
        valueSaved1dPct: measured(evaluated1d, numOrNull(obj.value_saved_1d_pct)),
        valueSaved7dPct: measured(evaluated7d, numOrNull(obj.value_saved_7d_pct)),
    };
};

const parseBasket = (raw: unknown): PaperDeskBasket => {
    const obj = isRecord(raw) ? raw : null;
    let curve: PaperDeskCurveId | null = null;
    let rows: unknown[] = [];
    if (obj) {
        for (const id of PAPER_DESK_CURVE_IDS) {
            const candidate = obj[id];
            if (Array.isArray(candidate) && candidate.length > 0) {
                curve = id;
                rows = candidate;
                break;
            }
        }
    }
    const longs: PaperDeskBasketLeg[] = [];
    const shorts: PaperDeskBasketLeg[] = [];
    for (const row of rows) {
        if (!isRecord(row)) continue;
        const symbol = strOrNull(row.symbol);
        const weight = numOrNull(row.weight);
        if (!symbol || weight === null || weight === 0) continue;
        const leg: PaperDeskBasketLeg = { symbol, weight, lastMarkPx: numOrNull(row.last_mark_px) };
        if (weight > 0) longs.push(leg);
        else shorts.push(leg);
    }
    longs.sort((a, b) => b.weight - a.weight);
    shorts.sort((a, b) => a.weight - b.weight);
    return { curve, longs, shorts };
};

/** Takes JSON or its text. Null when it isn't a status, which has `initialized` or `curves`. */
export const parsePaperDeskStatus = (raw: unknown): PaperDeskModel | null => {
    let value: unknown = raw;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        try {
            value = JSON.parse(trimmed);
        } catch {
            return null;
        }
    }
    if (!isRecord(value)) return null;
    if (typeof value.initialized !== 'boolean' && !isRecord(value.curves)) return null;

    const curvesObj = isRecord(value.curves) ? value.curves : {};
    const curves = PAPER_DESK_CURVE_IDS.map(id => parseCurve(id, curvesObj[id]));
    const byId: Record<PaperDeskCurveId, PaperDeskCurve> = {
        pure_taker: curves[0],
        maker_sim: curves[1],
        cloud_veto: curves[2],
        v3_overlay: curves[3],
    };

    return {
        initialized: boolOrNull(value.initialized) ?? isRecord(value.curves),
        engine: strOrNull(value.engine),
        message: strOrNull(value.message),
        curves,
        graduation: parseGraduation(value.graduation_gate, value.execution_telemetry, byId),
        veto: parseVetoAudit(value.veto_audit),
        basket: parseBasket(value.active_positions),
        generatedUtc: strOrNull(value.generated_utc),
    };
};
