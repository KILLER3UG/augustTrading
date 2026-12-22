import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
const theme = css.slice(css.indexOf('@theme {'), css.indexOf("[data-theme='light']"));

/** The value the dark theme declares, or a failure naming the token. A ramp
 *  that is missing does not error in the app: Tailwind falls back to its own
 *  defaults, and every grey and candle silently changes colour. */
const token = (name: string): string => {
    const hit = new RegExp(`${name}:\\s*(#[0-9a-f]{6});`).exec(theme);
    assert.ok(hit, `${name} is not declared in the dark theme`);
    return hit[1];
};

const luminance = (hex: string): number => {
    const [r, g, b] = [1, 3, 5]
        .map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string): number => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
};

const SURFACES = ['--color-surface-backdrop', '--color-surface-page', '--color-surface-panel', '--color-surface-raised'];

test('each surface step is lighter than the one under it', () => {
    const steps = SURFACES.map(s => luminance(token(s)));
    for (let i = 1; i < steps.length; i++) assert.ok(steps[i] > steps[i - 1], SURFACES[i]);
});

test('every ink step clears AA on every surface', () => {
    for (const step of [100, 200, 300, 400, 500, 600]) {
        for (const surface of SURFACES) {
            const ratio = contrast(token(`--color-zinc-${step}`), token(surface));
            assert.ok(ratio >= 4.5, `zinc-${step} on ${surface} is ${ratio.toFixed(2)}:1`);
        }
    }
});

test('gains and losses clear AA where prices are read', () => {
    for (const hue of ['--color-trade-up', '--color-trade-down']) {
        for (const surface of ['--color-surface-page', '--color-surface-panel']) {
            const ratio = contrast(token(hue), token(surface));
            assert.ok(ratio >= 4.5, `${hue} on ${surface} is ${ratio.toFixed(2)}:1`);
        }
    }
});

test('the named surfaces and the zinc steps behind them agree', () => {
    assert.equal(token('--color-surface-page'), token('--color-zinc-950'));
    assert.equal(token('--color-surface-panel'), token('--color-zinc-900'));
    assert.equal(token('--color-surface-raised'), token('--color-zinc-800'));
    assert.equal(token('--color-hairline'), token('--color-zinc-700'));
    assert.equal(token('--color-trade-down'), token('--color-rose-500'));
    assert.equal(token('--color-trade-up'), token('--color-emerald-500'));
});

// Owner ruling, 2026-12-22: "don't use green like a theme". A tint is easy to
// let back in one hex digit at a time, so neutral is held exactly.
test('the ground and the ink carry no hue', () => {
    const inks = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950].map(n => `--color-zinc-${n}`);
    for (const name of [...SURFACES, ...inks, '--color-hairline', '--color-line', '--color-accent']) {
        const hex = token(name);
        assert.ok(hex.slice(1, 3) === hex.slice(3, 5) && hex.slice(3, 5) === hex.slice(5, 7), `${name} is tinted: ${hex}`);
    }
});

test("August's own colour reads on every surface", () => {
    for (const surface of SURFACES) {
        const ratio = contrast(token('--color-august'), token(surface));
        assert.ok(ratio >= 4.5, `--color-august on ${surface} is ${ratio.toFixed(2)}:1`);
    }
});
