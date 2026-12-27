/**
 * Theme colors for charts and canvases, which take no CSS class. The color is read when it is asked for, because the
 * style sheet may load after this file.
 */

/** One canvas for the whole app, since a chart asks for dozens of colors. */
let swatch: CanvasRenderingContext2D | null | undefined;

const swatchContext = (): CanvasRenderingContext2D | null => {
    if (swatch !== undefined) return swatch;
    try {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        swatch = canvas.getContext('2d', { willReadFrequently: true });
    } catch {
        swatch = null;
    }
    return swatch;
};

/** Charts read these as they are. */
const isPlainColor = (v: string): boolean =>
    v.startsWith('#') || /^(rgba?|hsla?)\(/i.test(v);

/** Null when the browser can't paint the color. */
const toRgba = (value: string): string | null => {
    const ctx = swatchContext();
    if (!ctx) return null;
    try {
        // A color the browser doesn't know leaves the old one in place, which would then be returned.
        ctx.fillStyle = '#000000';
        ctx.fillStyle = value;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
        return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
    } catch {
        return null;
    }
};

export const chartColor = (token: string, fallback: string): string => {
    let resolved = fallback;
    try {
        const v = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
        if (v.length > 0) resolved = v;
    } catch { /* Outside a browser. */ }
    if (isPlainColor(resolved)) return resolved;
    // For example oklch, which the charts can't read.
    return toRgba(resolved) ?? (isPlainColor(fallback) ? fallback : toRgba(fallback) ?? '#888888');
};

/** A canvas can't read a CSS variable, so the font is written out here. */
export const chartFont = (px: number, weight = 500): string =>
    `${weight} ${px}px "Geist Variable", Inter, system-ui, sans-serif`;
