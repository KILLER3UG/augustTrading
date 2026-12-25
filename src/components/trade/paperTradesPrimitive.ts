/**
 * paperTradesPrimitive — the trader's paper trades, drawn on the candles they
 * happened on, the way OKX and Binance mark fills: a B or S dot where a trade
 * was opened and closed, a dashed line between the two, a Win or Loss tag with
 * the money and the ROE, and the live profit on the entry line while it is open.
 *
 * It listens to the one paper account itself, so the chart only attaches it and
 * tells it which coin is on screen. Read-only: it draws, it never trades.
 */
import {
    MismatchDirection,
    type IPrimitivePaneRenderer, type IPrimitivePaneView, type ISeriesPrimitive,
    type SeriesAttachedParameter, type SeriesType, type Time,
} from 'lightweight-charts';
import { getPaperAccount, subscribePaperAccount } from '../../services/paper/PaperBrokerService';
import type { PaperAccount, PaperPosition, PaperSettledTrade } from '../../services/paper/paperCore';
import {
    closedPaperReadout, openPaperReadout, OUTCOME_LABEL, paperTradeResults, signedPct, signedUsd, type PaperOutcome,
} from '../../services/paper/paperReadout';
import { paperMark } from '../../services/paper/paperMarks';
import { fmtChartPrice } from '../../utils/axisPriceFormat';
import { chartFont } from '../../utils/themeColors';
import { rectsOverlap, visibleRangeTags, type Rect, type VisibleRangeTag } from './visibleRangeTags';

/** Older trades stay in the panel's list; a chart full of dots reads as noise. */
const MAX_CLOSED_ON_CHART = 30;
/** How many 10px steps a crowded result tag may move to find room. */
const TAG_STEPS = 10;
const COLOR: Record<PaperOutcome, string> = { win: '#10b981', loss: '#f43f5e', even: '#a1a1aa' };
const BUY = '#10b981';
const SELL = '#f43f5e';

export interface PaperFillMark { key: string; t: number; price: number; action: 'B' | 'S' }
export interface PaperResultMark { key: string; entry: PaperFillMark; exit: PaperFillMark; outcome: PaperOutcome; text: string }
export interface PaperMarks { fills: PaperFillMark[]; results: PaperResultMark[]; open: PaperPosition[] }

/** The marks for one coin: every fill once, every settlement with its result. */
export const paperMarksFor = (
    account: Pick<PaperAccount, 'positions' | 'closedTrades'> | null,
    symbol: string,
): PaperMarks => {
    const coin = symbol.trim().toUpperCase();
    const fills = new Map<string, PaperFillMark>();
    const entryOf = (id: string, p: PaperPosition | PaperSettledTrade): PaperFillMark => {
        const mark: PaperFillMark = { key: `${id}:in`, t: p.openedAt / 1000, price: p.entryPrice, action: p.side === 'long' ? 'B' : 'S' };
        fills.set(mark.key, mark);
        return mark;
    };
    const open = (account?.positions ?? []).filter(p => p.symbol.toUpperCase() === coin);
    for (const p of open) entryOf(p.id, p);
    const trades = account ? paperTradeResults(account).filter(t => t.exits[0].symbol.toUpperCase() === coin) : [];
    const results = trades.slice(0, MAX_CLOSED_ON_CHART).flatMap(trade => trade.exits.map((t, i): PaperResultMark => {
        const entry = entryOf(t.positionId, t);
        const exit: PaperFillMark = {
            key: `${t.positionId}:out:${t.closedAt}:${i}`, t: t.closedAt / 1000, price: t.exitPrice, action: t.side === 'long' ? 'S' : 'B',
        };
        fills.set(exit.key, exit);
        // Only the last exit decides the trade, and it carries the whole result.
        const final = i === 0 && !trade.stillOpen;
        const { usd, roePct, outcome } = final ? trade : closedPaperReadout(t);
        return { key: exit.key, entry, exit, outcome, text: `${final ? OUTCOME_LABEL[outcome] : 'Partial'} ${signedUsd(usd)} (${signedPct(roePct)})` };
    }));
    return { fills: [...fills.values()], results, open };
};

/** Where a candle time and a price land on screen, or null off the data. */
type Project = (t: number, price: number) => { x: number; y: number; high: number; low: number } | null;

/** The nearest clear height, tried one way and then the other, inside the pane. */
const slideClear = (rect: Rect, step: number, height: number, hit: (r: Rect) => boolean): Rect => {
    for (const by of [step, -step]) {
        const moved = { ...rect };
        while (hit(moved)) moved.y += by;
        if (moved.y >= 0 && moved.y + moved.h <= height) return moved;
    }
    return rect;
};

const pill = (ctx: CanvasRenderingContext2D, r: Rect, text: string, color: string): void => {
    ctx.beginPath();
    ctx.roundRect(r.x, r.y, r.w, r.h, 4);
    ctx.fillStyle = '#18181b';
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, r.x + 6, r.y + r.h / 2 + 0.5);
};

class PaperTradesRenderer implements IPrimitivePaneRenderer {
    constructor(private readonly source: () => { marks: PaperMarks; project: Project; priceToY: (p: number) => number | null; markOf: (p: PaperPosition) => number | null; rangeTags: (textWidth: (label: string) => number) => VisibleRangeTag[] } | null) {}

    draw(target: Parameters<IPrimitivePaneRenderer['draw']>[0]): void {
        const s = this.source();
        if (!s) return;
        target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
            ctx.save();
            // The high and low price labels paint over this layer: keep clear.
            ctx.font = chartFont(10);
            const labels = s.rangeTags(label => ctx.measureText(label).width).map(tag => tag.rect);
            ctx.font = chartFont(10, 600);
            const taken: Rect[] = [...labels];
            const blocked = (rect: Rect): boolean => taken.some(t => rectsOverlap(t, rect));
            // Open trades first: their live profit always gets its place.
            for (const p of s.marks.open) {
                const readout = openPaperReadout(p, s.markOf(p));
                const y = s.priceToY(p.entryPrice);
                if (!readout || y === null || y < 0 || y > mediaSize.height) continue;
                const text = `${p.side === 'long' ? 'Long' : 'Short'} ${signedUsd(readout.usd)} (${signedPct(readout.roePct)})`;
                const w = ctx.measureText(text).width + 12;
                const rect = slideClear({ x: mediaSize.width - w - 8, y: y - 9, w, h: 18 }, 20, mediaSize.height, blocked);
                taken.push(rect);
                pill(ctx, rect, text, COLOR[readout.outcome]);
            }
            for (const r of s.marks.results) {
                const a = s.project(r.entry.t, r.entry.price);
                const b = s.project(r.exit.t, r.exit.price);
                if (!a || !b) continue;
                ctx.beginPath();
                ctx.setLineDash([4, 3]);
                ctx.moveTo(a.x, a.y);
                ctx.lineTo(b.x, b.y);
                ctx.strokeStyle = COLOR[r.outcome];
                ctx.lineWidth = 1.5;
                ctx.stroke();
                ctx.setLineDash([]);
            }
            // B sits under its candle, S above it; fills on one candle stack.
            const stacked = new Map<string, number>();
            const dotOf = new Map<string, { x: number; y: number }>();
            for (const f of s.marks.fills) {
                const at = s.project(f.t, f.price);
                if (!at || at.x < -10 || at.x > mediaSize.width + 10) continue;
                const slot = `${f.action}:${Math.round(at.x)}`;
                const away = f.action === 'B' ? 1 : -1;
                const under = stacked.get(slot);
                const from = under === undefined ? (away > 0 ? at.low : at.high) + away * 14 : under + away * 17;
                const box = slideClear({ x: at.x - 8, y: from - 8, w: 16, h: 16 }, away * 4, mediaSize.height, b => labels.some(t => rectsOverlap(t, b)));
                const y = box.y + 8;
                stacked.set(slot, y);
                dotOf.set(f.key, { x: at.x, y });
                ctx.beginPath();
                ctx.arc(at.x, y, 7.5, 0, Math.PI * 2);
                ctx.fillStyle = f.action === 'B' ? BUY : SELL;
                ctx.fill();
                ctx.fillStyle = '#ffffff';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(f.action, at.x, y + 0.5);
                taken.push(box);
            }
            // Newest first. A crowded tag moves away from the candles until it is
            // clear, or past the mark's other side when the pane ends first; one
            // with no room at all is left out and the panel still lists it.
            for (const r of s.marks.results) {
                const dot = dotOf.get(r.exit.key);
                if (!dot) continue;
                const w = ctx.measureText(r.text).width + 12;
                const x = Math.min(Math.max(4, dot.x - w / 2), Math.max(4, mediaSize.width - w - 4));
                const outside = (rect: Rect): boolean => rect.y < 0 || rect.y + rect.h > mediaSize.height;
                const place = (away: number): Rect => {
                    const rect = { x, y: away < 0 ? dot.y - 29 : dot.y + 11, w, h: 18 };
                    for (let i = 0; i < TAG_STEPS && blocked(rect); i++) rect.y += away * 10;
                    return rect;
                };
                const outward = r.exit.action === 'S' ? -1 : 1;
                let rect = place(outward);
                if (outside(rect)) rect = place(-outward);
                if (outside(rect) || blocked(rect)) continue;
                taken.push(rect);
                pill(ctx, rect, r.text, COLOR[r.outcome]);
            }
            ctx.restore();
        });
    }
}

export class PaperTradesPrimitive implements ISeriesPrimitive<Time> {
    private param: SeriesAttachedParameter<Time, SeriesType> | null = null;
    private account: PaperAccount | null = null;
    private marks: PaperMarks = { fills: [], results: [], open: [] };
    private symbol = '';
    private hidden = false;
    private user = '';
    private unsubscribe: (() => void) | null = null;
    private readonly views: readonly IPrimitivePaneView[];

    constructor() {
        const renderer = new PaperTradesRenderer(() => this.scene());
        this.views = [{ zOrder: () => 'top', renderer: () => renderer }];
    }

    attached(param: SeriesAttachedParameter<Time, SeriesType>): void {
        this.param = param;
        this.unsubscribe = subscribePaperAccount(account => { this.account = account; this.rebuild(); });
        this.read();
    }

    private read(): void {
        const { user, param } = this;
        if (!user || !param) return;
        void getPaperAccount(user).then(account => {
            if (this.param !== param || this.user !== user) return;
            this.account = account;
            this.rebuild();
        }).catch(() => { /* no readable account: no marks */ });
    }

    detached(): void {
        this.unsubscribe?.();
        this.unsubscribe = null;
        this.param = null;
    }

    paneViews(): readonly IPrimitivePaneView[] { return this.views; }

    show(symbol: string, hidden: boolean, user: string): void {
        if (user !== this.user) {
            // Another profile: its trades are not these.
            this.user = user;
            this.account = null;
            this.read();
        }
        this.symbol = symbol;
        this.hidden = hidden;
        this.rebuild();
    }

    private rebuild(): void {
        this.marks = paperMarksFor(this.account, this.symbol);
        this.param?.requestUpdate();
    }

    private scene(): ReturnType<ConstructorParameters<typeof PaperTradesRenderer>[0]> {
        const param = this.param;
        if (!param || this.hidden || this.marks.fills.length === 0) return null;
        const { series, chart } = param;
        const scale = chart.timeScale();
        const priceToY = (p: number): number | null => {
            const y = series.priceToCoordinate(p);
            return y === null ? null : Number(y);
        };
        const first = series.dataByIndex(0, MismatchDirection.NearestRight);
        const project: Project = (t, price) => {
            if (!first || t < Number(first.time)) return null; // before the loaded history
            let index = scale.timeToIndex(Math.floor(t) as Time, true) as number | null;
            if (index === null) return null;
            // Nearest is the NEXT candle for a time inside a candle: step back.
            let bar = series.dataByIndex(index, MismatchDirection.NearestLeft) as { time: Time; high?: number; low?: number } | null;
            if (bar && Number(bar.time) > t) {
                index -= 1;
                bar = series.dataByIndex(index, MismatchDirection.NearestLeft) as typeof bar;
            }
            const x = scale.logicalToCoordinate(index as never);
            const y = priceToY(price);
            if (!bar || x === null || y === null) return null;
            return { x: Number(x), y, high: priceToY(bar.high ?? price) ?? y, low: priceToY(bar.low ?? price) ?? y };
        };
        return {
            marks: this.marks, project, priceToY, markOf: p => paperMark(p.symbol),
            rangeTags: textWidth => visibleRangeTags({
                range: scale.getVisibleLogicalRange() as { from: number; to: number } | null,
                barAt: i => series.dataByIndex(i) as { high: number; low: number } | null,
                xOf: i => {
                    const x = scale.logicalToCoordinate(i as never);
                    return x === null ? null : Number(x);
                },
                yOf: priceToY, format: fmtChartPrice, textWidth,
            }),
        };
    }
}
