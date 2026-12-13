/**
 * Seconds to the close of the bar that opened at `barTime`, as m:ss.
 *
 * Lifted out of `TradingChart` as a pure move. It ticks itself, so a
 * countdown does not re-render the whole chart every second.
 */
import { useEffect, useState, type ReactElement } from 'react';
import { intervalSeconds, type ChartInterval } from '../../utils/chartIntervals';

const ChartBarCountdown = ({ barTime, interval }: { barTime: number; interval: ChartInterval }): ReactElement => {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const t = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(t);
    }, []);
    const left = Math.max(0, Math.ceil(barTime + intervalSeconds(interval) - now / 1000));
    return (
        <span
            data-testid="bar-countdown"
            className="rounded-[3px] border border-hairline bg-zinc-900/95 px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums text-zinc-300"
        >
            {`${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`}
        </span>
    );
};

export default ChartBarCountdown;
