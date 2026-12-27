/** A channel is painted through the points the trader placed, and a click finds it where it is painted. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { shapeGeometry } from '../src/components/trade/drawingGeometry';
import { hitTestDrawings } from '../src/components/trade/drawingHitTest';
import type { ChartDrawing } from '../src/services/trade/chartDrawings';

const PLOT_WIDTH = 900;
const heightAt = ([p, q]: { x: number; y: number }[], x: number): number => p.y + ((q.y - p.y) * (x - p.x)) / (q.x - p.x);

describe('a channel drawing', () => {
    for (const [name, a, b] of [
        ['rising', { x: 200, y: 300 }, { x: 400, y: 200 }],
        ['falling', { x: 150, y: 100 }, { x: 600, y: 340 }],
        ['placed right to left', { x: 700, y: 120 }, { x: 300, y: 260 }],
    ] as const) {
        it(`${name}: goes through both points and is found where it is painted`, () => {
            const shape = shapeGeometry('channel', [a, b], { plotW: PLOT_WIDTH, stroke: '#a1a1aa' })!;
            assert.equal(shape.lines.length, 2);
            const [first, second] = shape.lines;
            assert.ok(Math.abs(heightAt(first, a.x) - a.y) < 1e-6);
            assert.ok(Math.abs(heightAt(first, b.x) - b.y) < 1e-6);
            assert.ok(Math.abs(Math.abs(heightAt(second, a.x) - a.y) - Math.abs(a.y - b.y)) < 1e-6);

            const drawing: ChartDrawing = {
                id: 'c', shortId: '#D1', kind: 'channel', origin: 'user', color: '#a1a1aa', createdAt: 1,
                points: [{ t: a.x, p: a.y }, { t: b.x, p: b.y }],
            };
            for (const line of [first, second]) {
                const x = 20;
                const hit = hitTestDrawings(x, heightAt(line, x), [drawing], null, pt => ({ x: pt.t, y: pt.p }), PLOT_WIDTH, 500);
                assert.equal(hit?.drawing.id, 'c');
            }
        });
    }

    it('stays one upright line when both points are at the same time', () => {
        const shape = shapeGeometry('channel', [{ x: 50, y: 10 }, { x: 50, y: 90 }], { plotW: PLOT_WIDTH, stroke: '#a1a1aa' })!;
        assert.deepEqual(shape.lines, [[{ x: 50, y: 10 }, { x: 50, y: 90 }]]);
    });
});
