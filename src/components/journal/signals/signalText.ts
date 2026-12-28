import type { SignalRow } from '../../../types/signal';

/** A share between 0 and 1 as a percentage. */
export const pct = (n: number | null): string => (n === null ? '—' : `${(n * 100).toFixed(1)}%`);

/** Which exchanges the result was read from. */
export const venueLabel = (row: SignalRow): string => {
    const resolution = row.resolution;
    if (!resolution) return 'not settled';
    if (resolution.crossCheck === 'agree') return 'cross-checked OKX/Binance';
    if (resolution.crossCheck === 'disagree') return 'exchange mismatch';
    return resolution.primarySource === 'binance' ? 'Binance fallback · no cross-check' : 'no cross-check';
};

export const bars = (n: number): string => `${n} closed bar${n === 1 ? '' : 's'}`;
