/** Time left in the candle that opened at `barTime`, as m:ss. It ticks by itself, so the chart does not re-render
 *  every second. */
import { useEffect, useState, type ReactElement } from 'react';
import { intervalSeconds, type ChartInterval } from '../../utils/chartIntervals';

/** Counts on into the next candle when the feed is late with it, so the clock does not stop at 0:00. */
export const barSecondsLeft = (barTime: number, periodSeconds: number, nowSeconds: number): number => {
    if (!Number.isFinite(barTime) || !Number.isFinite(periodSeconds) || periodSeconds <= 0) return 0;
    const elapsed = nowSeconds - barTime;
    if (elapsed < 0) return Math.ceil(-elapsed) + periodSeconds;
    const intoBar = elapsed % periodSeconds;
    return Math.max(1, Math.ceil(periodSeconds - intoBar));
};

export const formatBarCountdown = (seconds: number): string =>
    `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

const ChartBarCountdown = ({ barTime, interval }: { barTime: number; interval: ChartInterval }): ReactElement => {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const t = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(t);
    }, []);
    const left = barSecondsLeft(barTime, intervalSeconds(interval), now / 1000);
    return (
        <span
            data-testid="bar-countdown"
            className="rounded-badge border border-hairline bg-surface-page px-1.5 py-0.5 text-right font-figure text-ui-2xs leading-none tabular-nums text-zinc-300"
        >
            {formatBarCountdown(left)}
        </span>
    );
};

export default ChartBarCountdown;
