/** The funding rate and the time left to the next payment. */

import React from 'react';
import { useSharedTicker } from '../../../hooks/useSharedTicker';
import { fmtPercent } from '../../../utils/formatters';

const fundingCountdown = (nextFundingTime: number, nowMs: number): string => {
    const left = nextFundingTime - nowMs;
    if (!Number.isFinite(left) || left <= 0) return '—';
    const h = Math.floor(left / 3_600_000);
    const m = Math.floor((left % 3_600_000) / 60_000);
    const s = Math.floor((left % 60_000) / 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
};

/** Under 30 minutes. A position held past it pays or receives. */
const fundingSoon = (nextFundingTime: number, nowMs: number): boolean => {
    const left = nextFundingTime - nowMs;
    return Number.isFinite(left) && left > 0 && left <= 30 * 60_000;
};

/** Only this small part renders every second, not the page. */
export const FundingClock: React.FC<{ nextFundingTime: number }> = ({ nextFundingTime }) => {
    const nowMs = useSharedTicker();
    return <span className={`font-figure text-ui-dense tabular-nums ${fundingSoon(nextFundingTime, nowMs) ? 'text-zinc-100' : 'text-zinc-500'}`}>{fundingCountdown(nextFundingTime, nowMs)}</span>;
};
export const FundingCountdown: React.FC<{ nextFundingTime: number; fundingRate: number }> = ({ nextFundingTime, fundingRate }) => {
    return (
        <span className="flex items-baseline gap-2">
            <span className="hidden text-ui-dense text-zinc-500 xl:inline">Funding</span>
            <span className="font-figure text-ui-sm font-medium tabular-nums text-zinc-300">
                {fmtPercent(fundingRate * 100, 4)}
            </span>
            <FundingClock nextFundingTime={nextFundingTime} />
        </span>
    );
};
