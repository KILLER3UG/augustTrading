/**
 * Shared primitive formatters — the canonical copies of what the 2026-09-15
 * dead-code sweep counted as "duplicated fmtPrice ×4, formatTime ×2".
 *
 * fmtPrice merges the two historical variants:
 *  · The desk variant (TradeView hero/strip, OrderBookPanel ladder — byte-
 *    identical copies): en-US fixed locale, 2 minimum decimals so mono/tabular
 *    columns keep their width, max 2 decimals ≥ $1000, else 4.
 *  · The screener variant (ScreenerPanel): locale-less toLocaleString (which
 *    silently localized separators per browser language — a drift risk against
 *    the en-US desk) with 6 decimals below $1.
 * The canonical rule takes the desk's fixed en-US + min-2 alignment and the
 * screener's sub-dollar precision: with the desk's old max-4, a sub-$0.01
 * perp (PEPE, SHIB) printed as "0.0000" on the ladder/hero — data destroyed.
 * Sites where output changes: sub-dollar desk prices gain real precision;
 * screener cells ≥$1 gain trailing ".00" and switch from user-locale to
 * en-US separators.
 *
 * NOT deduped here (peer-owned as of 2026-09-16): services/ui/
 * AutoCaptureService.ts's fmtPrice ('$'-prefixed display, a different
 * function) and the two formatTime copies — utils/analysisTrace.ts's
 * (ISO string → localized HH:MM:SS) and services/infrastructure/
 * SessionService.ts's (hour/minute → 'HH:MM' UTC clock pad). They share only
 * a name, not a body; folding them into this module needs an edit window on
 * those files.
 */

/**
 * Market price → en-US grouped string, precision scaled to magnitude:
 * ≥1000 → 2 decimals; 1–999.99 → up to 4; below 1 → up to 6. Always at
 * least 2 decimals so tabular columns line up. Non-finite input returns
 * '—' (call sites mostly guard already; this keeps stray NaN off the desk).
 */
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

/**
 * A grouped price without the column padding: whole numbers at ≥1000, four
 * figures below a dollar. The scanner evidence and the projection receipt print
 * inline numbers with it; `fmtPrice` is the aligned-column variant.
 */
export const fmtPriceShort = (n: number): string =>
    n.toLocaleString('en-US', { maximumFractionDigits: n >= 1000 ? 0 : priceDecimals(n) });

/** Ungrouped, for the text that AI models read: whole numbers from 1000, four figures below a dollar. */
export const fmtPricePlain = (n: number): string => n.toFixed(n >= 1000 ? 0 : priceDecimals(n));

/**
 * Percent readout → `66.7%`. Takes the value ALREADY in percent units
 * (0–100), not a fraction — the ledger, the dashboards and the gate all
 * carry percents that way, and a helper that silently multiplied would
 * double-scale half of them.
 *
 * `digits` is a required argument on purpose. Percent precision used to be
 * whatever each call site happened to leave behind, so the same win rate
 * printed as `66.66666666666667%` in one panel and `67%` in another, and a
 * raw float reflows its own column every tick. Declaring the digit count at
 * the call site keeps the glyph width fixed (doctrine: digits may change
 * while streaming, width may not). House standard: win rates 0, P&L 1,
 * spread 3, funding 4.
 *
 * Not for Brier scores — those are 0–1 probabilities rendered without a
 * percent sign, and this appends one.
 */
export const fmtPercent = (n: number, digits: number): string =>
    Number.isFinite(n)
        ? `${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`
        : '—';

/** "+0.28%" / "−0.26%": how far a price sits from a reference price. The Key
 *  levels card measures from the mark, the verdict card from the entry. */
export const formatDist = (price: number, reference: number | null): string => {
    if (reference === null || !Number.isFinite(reference) || reference <= 0) return '—';
    const pct = ((price - reference) / reference) * 100;
    const sign = pct >= 0 ? '+' : '−';
    return `${sign}${Math.abs(pct).toFixed(2)}%`;
};

/**
 * Notional volume — 24h quote volume, open interest — as $B / $M / $K. One
 * home, because this arithmetic lived inside a view file, which is how two
 * panels end up disagreeing about what the same number rounds to.
 */
export const fmtUsd = (n: number): string =>
    n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B`
        : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M`
            : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K`
                : `$${n.toFixed(2)}`;

/**
 * A count in compact units — a context window, a token budget: `128K`,
 * `1M`, `1.5M`. Null for a missing or non-positive count, so a badge can
 * decline to render rather than print `0`. One home: Settings printed the
 * same window from two byte-identical copies.
 */
export const fmtCompactCount = (n?: number): string | null => {
    if (!n || !Number.isFinite(n) || n <= 0) return null;
    if (n >= 1_000_000) {
        const m = Math.round(n / 100_000) / 10;
        return `${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)}M`;
    }
    if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
    return String(n);
};

/** A size on disk: `512 B`, `3.4 KB`, `1.25 MB`. MB carries two decimals —
 *  the notebook's memory pressure line speaks that voice, and a backup row
 *  reads the same file sizes. */
export const fmtBytes = (bytes: number): string => {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};
