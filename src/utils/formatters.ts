/** A price for a column: always two decimals, up to four below 1,000 and up to six below 1. "—" when it isn't a number. */
export const fmtPrice = (n: number): string => {
    if (!Number.isFinite(n)) return '—';
    return n.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: n >= 1000 ? 2 : n >= 1 ? 4 : 6,
    });
};

/** Decimals that keep four figures of a price: a coin under a cent must not print as "0.01". */
export const priceDecimals = (price: number): number => {
    const p = Math.abs(price);
    return !(p > 0) || !Number.isFinite(p) || p >= 10 ? 2 : p >= 1 ? 4 : Math.min(12, Math.ceil(-Math.log10(p)) + 3);
};

/** For a price inside a sentence: whole numbers from 1,000, four figures below a dollar. */
export const fmtPriceShort = (n: number): string =>
    n.toLocaleString('en-US', { maximumFractionDigits: n >= 1000 ? 0 : priceDecimals(n) });

/** Like `fmtPriceShort` without commas, for the text that AI models read. */
export const fmtPricePlain = (n: number): string => n.toFixed(n >= 1000 ? 0 : priceDecimals(n));

/**
 * Takes a percentage (0 to 100), not a fraction. The caller picks the decimals, so that a column keeps its width while
 * the number changes: 0 for win rates, 1 for profit, 3 for spread, 4 for funding.
 */
export const fmtPercent = (n: number, digits: number): string =>
    Number.isFinite(n)
        ? `${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`
        : '—';

/** How far a price is from a reference price, such as "+0.28%". */
export const formatDist = (price: number, reference: number | null): string => {
    if (reference === null || !Number.isFinite(reference) || reference <= 0) return '—';
    const pct = ((price - reference) / reference) * 100;
    const sign = pct >= 0 ? '+' : '−';
    return `${sign}${Math.abs(pct).toFixed(2)}%`;
};

/** A dollar amount such as $1.2B, $3.4M or $5.6K. */
export const fmtUsd = (n: number): string =>
    n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B`
        : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M`
            : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K`
                : `$${n.toFixed(2)}`;

/** Such as `128K` or `1.5M`. Null for a missing count, so a badge can stay away. */
export const fmtCompactCount = (n?: number): string | null => {
    if (!n || !Number.isFinite(n) || n <= 0) return null;
    if (n >= 1_000_000) {
        const m = Math.round(n / 100_000) / 10;
        return `${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)}M`;
    }
    if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
    return String(n);
};

/** Such as `512 B`, `3.4 KB` or `1.25 MB`. */
export const fmtBytes = (bytes: number): string => {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};
