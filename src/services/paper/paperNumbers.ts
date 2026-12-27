/** Number checks, rounding and price text shared by the paper account files. */
import { priceDecimals } from '../../utils/formatters';

export const round2 = (n: number): number => Math.round(n * 100) / 100;
export const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;
export const finitePositive = (n: unknown): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n > 0;

/** A price as a receipt prints it: no thousands separators, and never rounded to a different tick. */
export const roundPrice = (n: number): string => n.toLocaleString('en-US', {
    useGrouping: false, maximumFractionDigits: n >= 1000 ? 2 : Math.max(4, priceDecimals(n)),
});

export const signedUsd = (n: number): string => `${n >= 0 ? '+' : '-'}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
