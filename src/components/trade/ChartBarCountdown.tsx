/**
 * Seconds to the close of the bar that opened at `barTime`, as m:ss.
 *
 * Lifted out of `TradingChart` as a pure move. It ticks itself, so a
 * countdown does not re-render the whole chart every second.
 */
import { useEffect, useState, type ReactElement } from 'react';
import { intervalSeconds, type ChartInterval } from '../../utils/chartIntervals';

/**
 * Whole seconds left in the CURRENT bar. When the feed has not delivered the
 * next bar yet, `barTime` still names the one that just closed; clamping to 0
 * then froze the label at `0:00` until the next kline landed. Rolling over by
 * whole periods keeps the clock honest about the bar that is actually open:
 * at the boundary it reads the full period, never a stuck zero.
 */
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
