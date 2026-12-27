/** What the chart paints on its overlay canvas, one function per layer. */

import type { IChartApi, ISeriesApi } from 'lightweight-charts';
import type { LevelRow } from '../../../services/market/levelsCore';
import type { StructureRead } from '../../../services/market/swingStructureCore';
import { buildVolumeProfile } from '../../../services/market/volumeProfileCore';
import type { DrawKind, DrawPoint, DrawTool } from '../../../services/trade/chartDrawings';
import type { Series } from '../../../services/trade/chartIndicators';
import { fmtChartPrice } from '../../../utils/axisPriceFormat';
import { chartColor, chartFont } from '../../../utils/themeColors';
import { computeHoveredCandleStyle, findCandleIndexByTime } from '../candleHoverAnimation';
import { drawShape } from '../chartShapePainter';
import type { MagnetSnapResult, ScreenXY } from '../drawingHitTest';
import { visibleRangeTags } from '../visibleRangeTags';
import { CANDLE_DOWN, CANDLE_UP } from './candleColors';
import type { ChartRow } from './chartTypes';

/** The canvas, the size of the plot without its axes, and the chart it sits on. */
export interface PlotView {
    ctx: CanvasRenderingContext2D;
    plotW: number;
    plotH: number;
    chart: IChartApi | null;
    series: ISeriesApi<'Candlestick'> | null;
    rows: readonly ChartRow[];
    toScreen: (p: DrawPoint) => ScreenXY | null;
}

export interface BandPoints { times: number[]; upper: Series; lower: Series }

/** Shade between the Bollinger lines. Only visible bars are converted, which keeps panning fast. */
export const paintBand = ({ ctx, chart, toScreen }: PlotView, band: BandPoints): void => {
    const bandTs = chart?.timeScale();
    const bandRange = bandTs && typeof bandTs.getVisibleLogicalRange === 'function'
        ? bandTs.getVisibleLogicalRange()
        : null;
    const firstIdx = bandRange ? Math.max(0, Math.floor(Number(bandRange.from)) - 2) : 0;
    const lastIdx = bandRange ? Math.min(band.upper.length - 1, Math.ceil(Number(bandRange.to)) + 2) : band.upper.length - 1;
    const top: { x: number; y: number }[] = [];
    const bottom: { x: number; y: number }[] = [];
    for (let i = firstIdx; i <= lastIdx; i += 1) {
        if (band.upper[i] === null || band.lower[i] === null) continue;
        const hi = toScreen({ t: band.times[i], p: band.upper[i] as number });
        const lo = toScreen({ t: band.times[i], p: band.lower[i] as number });
        if (hi) top.push(hi);
        if (lo) bottom.push(lo);
    }
    if (top.length > 1 && bottom.length > 1) {
        ctx.beginPath();
        ctx.moveTo(top[0].x, top[0].y);
        for (let i = 1; i < top.length; i += 1) ctx.lineTo(top[i].x, top[i].y);
        for (let i = bottom.length - 1; i >= 0; i -= 1) ctx.lineTo(bottom[i].x, bottom[i].y);
        ctx.closePath();
        ctx.fillStyle = 'rgba(6, 182, 212, 0.09)';
        ctx.fill();
    }
};

/** Mark the bar an anchored VWAP starts from. */
export const paintVwapAnchor = ({ ctx, plotH, toScreen }: PlotView, anchorTime: number): void => {
    const ax = toScreen({ t: anchorTime, p: 0 });
    if (ax) {
        ctx.save();
        ctx.strokeStyle = chartColor('--color-zinc-400', '#a1a1aa');
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(ax.x, 0);
        ctx.lineTo(ax.x, plotH);
        ctx.stroke();
        ctx.restore();
    }
};

/** Volume by price along the right edge, with its busiest price (POC) and value area (VAH, VAL). */
const paintProfile = ({ ctx, plotW, series }: PlotView, rows: readonly ChartRow[], tone: 'range' | 'session'): void => {
    if (rows.length === 0) return;
    const prof = buildVolumeProfile(
        rows.map(c => ({ ...c, volume: c.volume ?? 0 })),
        { bins: 48 },
    );
    if (!prof) return;
    const vpPriceY = (p: number): number | null => {
        const y = series?.priceToCoordinate?.(p as never);
        return y === null || y === undefined || !Number.isFinite(Number(y)) ? null : Number(y);
    };
    const maxBin = Math.max(...prof.bins.map(b => b.volume));
    const maxW = plotW * 0.22;
    const barColor = tone === 'range' ? 'rgba(148, 163, 184, 0.30)' : 'rgba(180, 130, 220, 0.26)';
    ctx.save();
    for (const b of prof.bins) {
        if (b.volume <= 0) continue;
        const yTop = vpPriceY(b.priceHigh);
        const yBot = vpPriceY(b.priceLow);
        if (yTop === null || yBot === null) continue;
        const w = (b.volume / maxBin) * maxW;
        ctx.fillStyle = barColor;
        ctx.fillRect(plotW - w, yTop, w, Math.max(1, yBot - yTop - 1));
    }
    const hline = (price: number, color: string, dashed: boolean, label: string): void => {
        const y = vpPriceY(price);
        if (y === null) return;
        ctx.strokeStyle = color;
        ctx.setLineDash(dashed ? [4, 4] : []);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(plotW, y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.font = chartFont(10);
        ctx.fillStyle = color;
        ctx.fillText(label, plotW - ctx.measureText(label).width - 4, y - 3);
    };
    const pocColor = chartColor('--color-zinc-400', '#a1a1aa');
    const vaColor = chartColor('--color-zinc-500', '#71717a');
    hline(prof.valueAreaHigh, vaColor, true, 'VAH');
    hline(prof.valueAreaLow, vaColor, true, 'VAL');
    hline(prof.poc, pocColor, false, 'POC');
    ctx.restore();
};

export const paintVisibleRangeProfile = (plot: PlotView): void => {
    const vpTs = plot.chart?.timeScale();
    const vpRows = plot.rows;
    const vpRange = vpTs && typeof vpTs.getVisibleLogicalRange === 'function' ? vpTs.getVisibleLogicalRange() : null;
    if (vpRange && vpRows.length > 0) {
        const first = Math.max(0, Math.floor(Number(vpRange.from)));
        const last = Math.min(vpRows.length - 1, Math.ceil(Number(vpRange.to)));
        paintProfile(plot, vpRows.slice(first, last + 1), 'range');
    }
};

export const paintSessionProfile = (plot: PlotView): void => {
    // The current UTC day.
    const all = plot.rows;
    if (all.length > 0) {
        const dayStart = Math.floor(all[all.length - 1].time / 86400) * 86400;
        const session = all.filter(c => c.time >= dayStart);
        paintProfile(plot, session, 'session');
    }
};

/** The same levels the `session_levels` tool gives the model. */
export const paintSessionLevels = ({ ctx, plotW, series }: PlotView, levels: readonly LevelRow[]): void => {
    if (levels.length === 0) return;
    ctx.save();
    ctx.font = chartFont(10);
    for (const row of levels) {
        const y = series?.priceToCoordinate?.(row.price as never);
        if (y === null || y === undefined || !Number.isFinite(Number(y))) continue;
        const above = row.side === 'above';
        ctx.strokeStyle = above ? 'rgba(244, 63, 94, 0.40)' : 'rgba(16, 185, 129, 0.40)';
        ctx.lineWidth = 1;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(0, Number(y));
        ctx.lineTo(plotW, Number(y));
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = above ? 'rgba(244, 63, 94, 0.80)' : 'rgba(16, 185, 129, 0.80)';
        ctx.fillText(row.label, plotW - ctx.measureText(row.label).width - 4, Number(y) - 3);
    }
    ctx.restore();
};

/** A triangle at each swing, and the last break of structure. */
export const paintSwings = ({ ctx, chart, series }: PlotView, structure: StructureRead): void => {
    ctx.save();
    ctx.font = chartFont(10);
    const swTs = chart?.timeScale();
    for (const sw of structure.swings) {
        const x = swTs?.logicalToCoordinate(sw.index as never);
        const y = series?.priceToCoordinate?.(sw.price as never);
        if (x === null || x === undefined || y === null || y === undefined) continue;
        ctx.fillStyle = sw.kind === 'high' ? '#fafafa' : '#a1a1aa';
        const yy = sw.kind === 'high' ? Number(y) - 6 : Number(y) + 6;
        ctx.beginPath();
        if (sw.kind === 'high') {
            ctx.moveTo(Number(x), yy - 4);
            ctx.lineTo(Number(x) - 3.5, yy + 2);
            ctx.lineTo(Number(x) + 3.5, yy + 2);
        } else {
            ctx.moveTo(Number(x), yy + 4);
            ctx.lineTo(Number(x) - 3.5, yy - 2);
            ctx.lineTo(Number(x) + 3.5, yy - 2);
        }
        ctx.closePath();
        ctx.fill();
    }
    if (structure.lastBreak) {
        const b = structure.lastBreak;
        const y = series?.priceToCoordinate?.(b.level as never);
        if (y !== null && y !== undefined && Number.isFinite(Number(y))) {
            ctx.fillStyle = b.kind === 'BOS' ? '#fafafa' : '#a1a1aa';
            ctx.fillText(`${b.kind} ${b.direction}`, 6, Number(y) - 4);
        }
    }
    ctx.restore();
};

/** Enlarge and brighten the candle under the pointer, fading out the ones just left. */
export const paintHoveredCandles = ({ ctx, plotW, plotH, chart, series, rows }: PlotView, anims: ReadonlyMap<number, number>): void => {
    const timeScale = chart?.timeScale();
    if (anims.size === 0 || !chart || !series || !timeScale
        || typeof timeScale.logicalToCoordinate !== 'function'
        || typeof series.priceToCoordinate !== 'function') return;
    const bars = rows.length > 0
        ? rows
        : ((series.data?.() ?? []) as readonly ChartRow[]);
    if (bars.length === 0) return;
    const mainPaneH = (() => {
        try {
            const h0 = chart.panes?.()?.[0]?.getHeight?.();
            return typeof h0 === 'number' && Number.isFinite(h0) && h0 > 0
                ? Math.min(plotH, h0)
                : plotH;
        } catch {
            return plotH;
        }
    })();
    let barSpacing = 6;
    if (bars.length >= 2) {
        const refIdx = Math.floor((bars.length - 1) / 2);
        const rx1 = timeScale.logicalToCoordinate(refIdx as never);
        const rx2 = timeScale.logicalToCoordinate((refIdx + 1) as never);
        if (rx1 !== null && rx1 !== undefined && rx2 !== null && rx2 !== undefined) {
            const measured = Math.abs(Number(rx2) - Number(rx1));
            if (Number.isFinite(measured) && measured > 0) barSpacing = measured;
        }
    } else {
        const configured = timeScale.options?.()?.barSpacing;
        if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
            barSpacing = configured;
        }
    }
    const upColor = CANDLE_UP();
    const downColor = CANDLE_DOWN();
    const activeEntries = [...anims.entries()]
        .filter(([, p]) => p > 0.001)
        .sort((a, b) => a[1] - b[1]);
    if (activeEntries.length === 0) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotW, mainPaneH);
    ctx.clip();
    for (const [barTime, progress] of activeEntries) {
        const idx = findCandleIndexByTime(bars, barTime);
        if (idx < 0) continue;
        const bar = bars[idx];
        const cx = timeScale.logicalToCoordinate(idx as never);
        const openY = series.priceToCoordinate(bar.open as never);
        const closeY = series.priceToCoordinate(bar.close as never);
        const highY = series.priceToCoordinate(bar.high as never);
        const lowY = series.priceToCoordinate(bar.low as never);
        if (cx === null || cx === undefined
            || openY === null || openY === undefined
            || closeY === null || closeY === undefined
            || highY === null || highY === undefined
            || lowY === null || lowY === undefined) continue;
        const xNum = Number(cx);
        if (!Number.isFinite(xNum) || xNum < -20 || xNum > plotW + 20) continue;
        const baseColor = bar.close >= bar.open ? upColor : downColor;
        const geo = computeHoveredCandleStyle({
            centerX: xNum,
            openY: Number(openY),
            closeY: Number(closeY),
            highY: Number(highY),
            lowY: Number(lowY),
            barSpacing,
            baseColor,
            progress,
        });
        ctx.save();
        ctx.globalAlpha = geo.alpha;
        ctx.shadowColor = geo.glowColor;
        ctx.shadowBlur = geo.glowBlur;

        ctx.strokeStyle = geo.fillColor;
        ctx.lineWidth = geo.wickWidth;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(geo.wickX, geo.wickTopY);
        ctx.lineTo(geo.wickX, geo.wickBottomY);
        ctx.stroke();

        ctx.fillStyle = geo.fillColor;
        if (typeof ctx.roundRect === 'function' && geo.bodyRadius > 0.1) {
            ctx.beginPath();
            ctx.roundRect(geo.bodyX, geo.bodyY, geo.bodyWidth, geo.bodyHeight, geo.bodyRadius);
            ctx.fill();
        } else {
            ctx.fillRect(geo.bodyX, geo.bodyY, geo.bodyWidth, geo.bodyHeight);
        }

        ctx.shadowBlur = 0;
        ctx.strokeStyle = geo.rimColor;
        ctx.lineWidth = 0.85;
        if (typeof ctx.roundRect === 'function' && geo.bodyRadius > 0.1) {
            ctx.beginPath();
            ctx.roundRect(geo.bodyX + 0.4, geo.bodyY + 0.4, Math.max(0.5, geo.bodyWidth - 0.8), Math.max(0.5, geo.bodyHeight - 0.8), geo.bodyRadius);
            ctx.stroke();
        } else {
            ctx.strokeRect(geo.bodyX + 0.4, geo.bodyY + 0.4, Math.max(0.5, geo.bodyWidth - 0.8), Math.max(0.5, geo.bodyHeight - 0.8));
        }
        ctx.restore();
    }
    ctx.restore();
};

/** Tag the highest and lowest price on screen. */
export const paintRangeTags = ({ ctx, chart, series }: PlotView): void => {
    const markTs = chart?.timeScale();
    if (!series || !markTs || typeof markTs.getVisibleLogicalRange !== 'function') return;
    const bars = (series.data?.() ?? []) as readonly { high: number; low: number }[];
    const at = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
    ctx.font = chartFont(10);
    for (const { kind, label, barX, flip, rect } of visibleRangeTags({
        range: markTs.getVisibleLogicalRange() as { from: number; to: number } | null,
        barAt: i => bars[i],
        xOf: i => at(markTs.logicalToCoordinate(i as never)),
        yOf: p => at(series.priceToCoordinate(p as never)),
        format: fmtChartPrice,
        textWidth: text => ctx.measureText(text).width,
    })) {
        ctx.fillStyle = chartColor('--color-surface-raised', '#2a2a2a');
        ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
        ctx.fillStyle = kind === 'high'
            ? chartColor('--color-zinc-400', '#a1a1aa')
            : chartColor('--color-zinc-300', '#d4d4d8');
        ctx.fillText(label, rect.x + 8, rect.y + 10);
        // Drawn, because the font may not have an arrow.
        const ax = barX + (flip ? 1 : -1);
        const back = flip ? 4 : -4;
        const ay = rect.y + 7;
        ctx.beginPath();
        ctx.moveTo(ax + back, ay - 3);
        ctx.lineTo(ax, ay);
        ctx.lineTo(ax + back, ay + 3);
        ctx.closePath();
        ctx.fill();
    }
};

export const paintMeasureBox = (ctx: CanvasRenderingContext2D, { start, end }: { start: ScreenXY; end: ScreenXY }): void => {
    const left = Math.min(start.x, end.x);
    const top = Math.min(start.y, end.y);
    const rw = Math.abs(end.x - start.x);
    const rh = Math.abs(end.y - start.y);
    ctx.save();
    ctx.fillStyle = 'rgba(250, 250, 250, 0.06)';
    ctx.fillRect(left, top, rw, rh);
    ctx.strokeStyle = 'rgba(212, 212, 216, 0.65)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(left, top, rw, rh);
    ctx.setLineDash([]);
    const midX = left + rw / 2;
    const midY = top + rh / 2;
    ctx.strokeStyle = 'rgba(228, 228, 231, 0.55)';
    ctx.beginPath();
    ctx.moveTo(midX, start.y);
    ctx.lineTo(midX, end.y);
    ctx.moveTo(start.x, midY);
    ctx.lineTo(end.x, midY);
    ctx.stroke();
    ctx.restore();
};

export const paintMagnetReticle = (ctx: CanvasRenderingContext2D, snap: MagnetSnapResult): void => {
    ctx.save();
    ctx.strokeStyle = '#fafafa';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.arc(snap.x, snap.y, 4.5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = 'rgba(24, 24, 27, 0.85)';
    ctx.fillRect(snap.x + 7, snap.y - 11, 24, 13);
    ctx.fillStyle = '#e4e4e7';
    ctx.font = chartFont(10);
    ctx.fillText((snap.field ?? 'o')[0].toUpperCase(), snap.x + 15, snap.y - 1);
    ctx.restore();
};

/** The drawing being placed. A channel's second line is previewed just above the first. */
export const paintDraft = (
    { ctx, plotW, plotH, series }: PlotView, tool: DrawTool, points: readonly ScreenXY[], color: string, lineWidth: number,
): void => {
    const plain = tool === 'cursor' || tool === 'erase' || tool === 'measure' || tool === 'text' || tool === 'measured_move';
    const kind: DrawKind = plain ? 'trend' : tool;
    const preview = kind === 'channel' && points.length === 2
        ? [points[0], points[1], { x: points[0].x, y: points[0].y - 36 }]
        : [...points];
    const priceAt = (y: number): number => (series ? Number(series.coordinateToPrice(y as never)) : NaN);
    drawShape({ ctx, plotW, plotH, priceAt }, kind, preview, color, `${color}22`, undefined, lineWidth);
};
