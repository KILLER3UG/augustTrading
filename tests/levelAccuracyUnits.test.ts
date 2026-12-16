/**
 * The level scorers judge a drawing only on bars AFTER it was drawn — in
 * whatever unit the bars carry. The badge passes `KlineService` bars, whose
 * `time` is Binance's open time in MILLISECONDS; the chart passes its own rows
 * in SECONDS. A seconds-only comparison let every millisecond bar count as
 * "after", so a level the market touched before the plan existed read as
 * reached (the owner's recording: "LEVELS 100% reached (4/4)" on a plan whose
 * entry price never came back).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scoreDrawnLevel, scoreDrawnShape } from '../src/services/trade/tradePlanLevels';
import type { ChartDrawing } from '../src/services/trade/chartDrawings';

const STEP_S = 900;
const DRAWN_S = 1_700_000_000;
const LEVEL = 44_930;

/** 10 bars that span the level BEFORE the drawing, then 6 that stay well below it. */
const tapeSeconds = () => {
    const bars: { time: number; open: number; high: number; low: number; close: number }[] = [];
    for (let i = 10; i >= 1; i--) bars.push({ time: DRAWN_S - i * STEP_S, open: LEVEL, high: LEVEL + 50, low: LEVEL - 50, close: LEVEL });
    for (let i = 0; i < 6; i++) bars.push({ time: DRAWN_S + i * STEP_S, open: 44_000, high: 44_100, low: 43_900, close: 44_000 });
    return bars;
};
const tapeMs = () => tapeSeconds().map((b) => ({ ...b, time: b.time * 1000 }));

describe('level accuracy reads the bar time unit it is given', () => {
    it('scoreDrawnLevel: a pre-drawing touch is not a hit, in seconds', () => {
        assert.equal(scoreDrawnLevel(LEVEL, tapeSeconds(), DRAWN_S).verdict, 'untouched');
    });
    it('scoreDrawnLevel: a pre-drawing touch is not a hit, in milliseconds (the badge path)', () => {
        const s = scoreDrawnLevel(LEVEL, tapeMs(), DRAWN_S);
        assert.equal(s.verdict, 'untouched');
        assert.equal(s.barsSince, 6);
    });
    it('scoreDrawnShape: the same for an hline over millisecond bars', () => {
        const drawing = { id: 'x', kind: 'hline', points: [{ t: DRAWN_S, p: LEVEL }], createdAt: DRAWN_S * 1000 } as unknown as ChartDrawing;
        const ms = scoreDrawnShape(drawing, tapeMs(), { barSeconds: STEP_S });
        const sec = scoreDrawnShape(drawing, tapeSeconds(), { barSeconds: STEP_S });
        assert.equal(ms.verdict, sec.verdict);
        assert.equal(sec.verdict, 'untouched');
    });
    it('control: a touch AFTER the drawing is still a hit in both units', () => {
        const touch = (bars: ReturnType<typeof tapeSeconds>) => bars.map((b, i) => (i === 13 ? { ...b, high: LEVEL + 10 } : b));
        assert.equal(scoreDrawnLevel(LEVEL, touch(tapeSeconds()), DRAWN_S).verdict, 'touched');
        assert.equal(scoreDrawnLevel(LEVEL, touch(tapeMs()), DRAWN_S).verdict, 'touched');
    });
});
