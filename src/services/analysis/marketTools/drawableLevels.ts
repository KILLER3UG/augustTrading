/**
 * What to draw on the chart for a tool's answer. The model only names the tool: the app runs it again and draws the
 * prices that it gives, so that a drawing never has a price from the model.
 */

type DrawingColor = 'emerald' | 'rose' | 'amber' | 'sky' | 'violet';

interface DrawableHline { label: string; price: number; color: DrawingColor }
interface DrawableZone { label: string; top: number; bottom: number; color: DrawingColor }
/** A line between two points. Times are in seconds. */
interface DrawableTrend { label: string; t0: number; p0: number; t1: number; p1: number; color: DrawingColor }

interface DrawableSet {
    hlines: DrawableHline[];
    zones: DrawableZone[];
    trends?: DrawableTrend[];
}

/** An answer comes back as JSON text, so nothing in it has a known type. */
type Fields = Record<string, unknown>;

const fields = (value: unknown): Fields => (value && typeof value === 'object' ? value as Fields : {});
const rows = (value: unknown, max: number = Infinity): Fields[] => (Array.isArray(value) ? value.slice(0, max).map(fields) : []);
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const text = (value: unknown, fallback: string = ''): string => String(value ?? fallback);

/** Collects the drawing. Leaves out what has no usable price or whose name does not fit the caller's filter. */
class Sketch {
    readonly hlines: DrawableHline[] = [];
    readonly zones: DrawableZone[] = [];
    readonly trends: DrawableTrend[] = [];

    constructor(private readonly filter: string[]) {}

    /** `name` is what the filter is compared with, when it is not the label. */
    line(label: string, price: unknown, color: DrawingColor, name: string = label): void {
        const at = num(price);
        if (at !== null && at > 0 && this.isWanted(name)) this.hlines.push({ label, price: at, color });
    }

    zone(label: string, area: Fields, color: DrawingColor, name: string = label): void {
        const top = num(area.top);
        const bottom = num(area.bottom);
        if (top === null || bottom === null || top <= 0 || bottom <= 0 || !this.isWanted(name)) return;
        this.zones.push({ label, top, bottom, color });
    }

    trend(label: string, from: Fields, to: Fields, color: DrawingColor): void {
        const [t0, p0, t1, p1] = [num(from.time), num(from.price), num(to.time), num(to.price)];
        if (t0 === null || p0 === null || t1 === null || p1 === null || p0 <= 0 || p1 <= 0) return;
        if (this.isWanted(label)) this.trends.push({ label, t0, p0, t1, p1, color });
    }

    private isWanted(name: string): boolean {
        return this.filter.length === 0 || this.filter.some(part => name.toLowerCase().includes(part.toLowerCase()));
    }
}

const DIVERGENCE_NAME: Readonly<Record<string, string>> = {
    regular_bullish: 'Reg Bull Div',
    regular_bearish: 'Reg Bear Div',
    hidden_bullish: 'Hid Bull Div',
    hidden_bearish: 'Hid Bear Div',
};

const DRAW: Readonly<Record<string, (sketch: Sketch, values: Fields) => void>> = {
    volume_profile: (sketch, { poc, value_area_high: high, value_area_low: low }) => {
        sketch.line('POC', poc, 'amber');
        if (num(high) === null || num(low) === null) return;
        sketch.line('VAH', high, 'sky');
        sketch.line('VAL', low, 'sky');
        sketch.zone('value area (70%)', { top: high, bottom: low }, 'violet', 'value area');
    },
    naked_pocs: (sketch, { naked }) => {
        for (const { poc, session, week } of rows(naked)) {
            const period = text(session ?? week, 'POC');
            sketch.line(`naked POC ${period}`, poc, 'violet', period);
        }
    },
    vwap: (sketch, { vwap, bands }) => {
        const { one_upper: upper, one_lower: lower } = fields(bands);
        sketch.line('VWAP', vwap, 'sky');
        sketch.line('VWAP +1σ', upper, 'violet', '±1σ');
        sketch.line('VWAP −1σ', lower, 'violet', '±1σ');
    },
    auction_state: (sketch, { initial_balance: ib, value_rotation: rotation }) => {
        sketch.line('IB high', fields(ib).high, 'amber', 'IB');
        sketch.line('IB low', fields(ib).low, 'amber', 'IB');
        sketch.line('VA rotation target', fields(rotation).target, 'emerald', 'rotation');
    },
    get_key_levels: (sketch, { session_levels: levels }) => {
        for (const { label, price, side } of rows(fields(levels).rows, 12)) {
            sketch.line(text(label, 'level'), price, side === 'above' ? 'sky' : 'emerald');
        }
    },
    swing_structure: (sketch, { fib, last_break: lastBreak }) => {
        for (const { ratio, price, confluence } of rows(fields(fib).levels)) {
            sketch.line(`fib ${text(ratio)} (${text(confluence, '0')}×)`, price, 'violet', `fib ${text(ratio)}`);
        }
        const { kind, direction, level } = fields(lastBreak);
        sketch.line(`${text(kind, 'break')} ${text(direction)}`, level, direction === 'bullish' ? 'emerald' : 'rose', 'break');
    },
    liquidity: (sketch, { equal_highs_lows: equal, untested_swings: untested }) => {
        for (const { price, side, touches } of rows(equal, 6)) {
            sketch.line(`equal ${text(side)} (${text(touches, '?')}×)`, price, 'violet', 'equal');
        }
        for (const { kind, price } of rows(untested, 4)) sketch.line(`untested swing ${text(kind)}`, price, 'amber', 'swing');
    },
    imbalances: (sketch, { gaps }) => {
        for (const gap of rows(gaps, 6)) {
            if (gap.fill === 'filled') continue;
            sketch.zone(`FVG ${text(gap.direction)} (${text(gap.fill)})`, gap, gap.direction === 'bullish' ? 'emerald' : 'rose', 'FVG');
        }
    },
    sr_zones: (sketch, { zones }) => {
        for (const zone of rows(zones, 6)) {
            sketch.zone(`S/R ${text(zone.kind)} (${text(zone.touches, '?')}×)`, zone, zone.kind === 'supply' ? 'rose' : 'emerald', 'zone');
        }
    },
    wyckoff_events: (sketch, { range, events }) => {
        sketch.line('range top', fields(range).top, 'sky', 'range');
        sketch.line('range bottom', fields(range).bottom, 'sky', 'range');
        for (const { kind, level, confidence } of rows(events, 4)) {
            if (kind !== 'spring' && kind !== 'upthrust') continue;
            sketch.line(`${kind} (${text(confidence)})`, level, kind === 'spring' ? 'emerald' : 'rose', kind);
        }
    },
    divergences: (sketch, { divergences }) => {
        for (const { indicator, kind, pivotA, pivotB } of rows(divergences, 6)) {
            const id = text(kind);
            const label = `${text(indicator, 'rsi').toUpperCase()} ${DIVERGENCE_NAME[id] ?? id}`;
            sketch.trend(label, fields(pivotA), fields(pivotB), id.includes('bullish') ? 'emerald' : 'rose');
        }
    },
};

/** The tools whose answer can be drawn. */
export const DRAWABLE_TOOLS: readonly string[] = Object.keys(DRAW);

/** The drawing for an answer, or null when it has no values or its tool has no drawing. `filter` keeps matching names. */
export const drawableLevelsFor = (
    tool: string,
    answer: { values?: unknown },
    filter: string[] = [],
): DrawableSet | null => {
    if (!answer?.values || !DRAWABLE_TOOLS.includes(tool)) return null;
    const sketch = new Sketch(filter);
    DRAW[tool](sketch, fields(answer.values));
    const { hlines, zones, trends } = sketch;
    return { hlines, zones, ...(trends.length > 0 ? { trends } : {}) };
};
