import type { FC } from 'react';
import type { Kline } from '../../../services/analysis/MarketDataService';
import type { ReplayPosition } from '../../../services/paper/replayPractice';
import { outcomeText } from '../../../utils/outcomeTone';

const WIDTH = 640;
const HEIGHT = 140;
const MARGIN = 10;
const SHOWN_BARS = 72;

interface ReplayChartProps {
    bars: readonly Kline[];
    position: ReplayPosition | null;
    /** Hides the real prices. 1 shows them. */
    priceScale: number;
}

/** The last closes as a line, with the entry, stop and target of the open trade. */
const ReplayChart: FC<ReplayChartProps> = ({ bars, position, priceScale }) => {
    const shown = bars.slice(-SHOWN_BARS);
    if (shown.length < 2) {
        return <div className="flex h-36 items-center justify-center text-ui-xs text-zinc-500">Load bars to begin replay.</div>;
    }
    const lines = position ? [
        { price: position.entryPrice * priceScale, look: 'text-zinc-400', dashes: '3 3' },
        { price: position.stopLoss * priceScale, look: outcomeText('loss'), dashes: '4 2' },
        { price: position.takeProfit * priceScale, look: outcomeText('win'), dashes: '4 2' },
    ] : [];
    const linePrices = lines.map(line => line.price);
    const max = Math.max(...shown.map(b => b.high * priceScale), ...linePrices);
    const min = Math.min(...shown.map(b => b.low * priceScale), ...linePrices);
    // A flat market must not fill the whole height, or divide by zero.
    const span = Math.max(max - min, max * 0.001, 1e-8);
    const yOf = (price: number): number => HEIGHT - MARGIN - ((price - min) / span) * (HEIGHT - 2 * MARGIN);
    const stepX = (WIDTH - 2 * MARGIN) / (shown.length - 1);
    const points = shown.map((b, i) => `${(MARGIN + i * stepX).toFixed(1)},${yOf(b.close * priceScale).toFixed(1)}`).join(' ');

    return (
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="h-36 w-full rounded-control border border-hairline bg-surface-page" aria-label="Frozen replay chart">
            {lines.map(({ price, look, dashes }, i) => (
                <line key={i} x1="0" x2={WIDTH} y1={yOf(price)} y2={yOf(price)} stroke="currentColor" className={look} strokeDasharray={dashes} strokeWidth="1" />
            ))}
            <polyline fill="none" stroke="currentColor" className="text-zinc-200" strokeWidth="1.5" points={points} />
        </svg>
    );
};

export default ReplayChart;
