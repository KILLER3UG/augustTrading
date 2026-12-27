/**
 * demoCandles — the sample price chart of the PUBLIC WEB DEMO, and nothing else.
 *
 * Binance is blocked in some countries, so a visitor there would open the demo
 * on an empty chart. These candles draw the setup the sample chat describes:
 * price sweeps the range low, closes back above it, and reaches the target.
 *
 * THEY ARE A PICTURE, NOT MARKET DATA. Only `DemoSampleChart` may read them. No
 * fetcher returns them, so no analysis, alert, paper trade or screenshot can
 * take one for a real price. `time` is a bar number: they have no date.
 */
import { DEMO_CHART_PLAN } from './demoWorkspace';

interface DemoCandle { time: number; open: number; high: number; low: number; close: number }

const { entry: ENTRY, stop: STOP, target: TARGET } = DEMO_CHART_PLAN;
/** The level the sample answer says price closed back above. */
export const DEMO_RANGE_LOW = ENTRY - 200;

/** [bar, close] turning points; the closes between them are interpolated. */
const PATH: readonly (readonly [number, number])[] = [
    [0, 101_300], [9, 102_250], [20, 100_350], [31, 102_100], [44, 100_100], [52, 101_150],
    [62, 99_950], [64, 99_450], [66, 100_050], [70, 100_650], [75, 100_250], [88, 101_800],
    [94, 101_350], [106, 102_650], [111, 102_300], [119, 102_700],
];

const closeAt = (bar: number): number => {
    const next = Math.max(1, PATH.findIndex(([at]) => at >= bar));
    const [fromBar, from] = PATH[next - 1];
    const [toBar, to] = PATH[next];
    const line = from + ((to - from) * (bar - fromBar)) / (toBar - fromBar);
    // A fixed wobble, so the bars are not a ruler line. It is zero on the
    // turning points, which keeps the story exact.
    const wobble = bar === fromBar || bar === toBar ? 0 : Math.sin(bar * 2.4) * 110;
    return Math.round(line + wobble);
};

export const buildDemoCandles = (): DemoCandle[] => {
    const last = PATH[PATH.length - 1][0];
    return Array.from({ length: last + 1 }, (_, time) => {
        const close = closeAt(time);
        const open = time === 0 ? close - 120 : closeAt(time - 1);
        const wick = (seed: number): number => Math.round(35 + 75 * Math.abs(Math.sin(time * seed)));
        return {
            time, open, close,
            high: Math.max(open, close) + wick(1.7),
            low: Math.min(open, close) - wick(3.1),
        };
    });
};

/** The three lines of the sample plan. */
export const DEMO_CHART_LEVELS = [
    { label: 'Sample target', price: TARGET },
    { label: 'Sample entry', price: ENTRY },
    { label: 'Sample stop', price: STOP },
] as const;
