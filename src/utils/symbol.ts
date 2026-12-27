/**
 * Reads coin names. Always use these functions: removing "USD" anywhere in a name would turn USDC into C and mix up
 * coins. Only the end of the name is cut here.
 */

/** The longest first, so that 'USDT' isn't cut as 'USD'. */
const QUOTE_SUFFIXES = [
    'FDUSD', 'USDS', 'USDC', 'USDT', 'TUSD', 'BUSD', 'BUSDT', 'USDD', 'PERP', 'USD',
] as const;

/** Canonical uppercase symbol with any non-alphanumeric separators removed. */
const fullSymbol = (input: string): string =>
    (input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Removes one quote currency from the end. '' when nothing else is there ("USD"); use `baseOf` to keep the name then. */
const stripQuoteSuffix = (input: string): string => {
    const s = fullSymbol(input);
    for (const q of QUOTE_SUFFIXES) {
        if (s.endsWith(q)) return s.slice(0, s.length - q.length);
    }
    return s;
};

/** The coin of a pair: "BTCUSDT" → "BTC", "USDCUSDT" → "USDC", and "USDC" stays "USDC". */
export const baseOf = (input: string): string => {
    const s = fullSymbol(input);
    const stripped = stripQuoteSuffix(s);
    // A strip that ate the whole token meant it WAS a quote — keep it intact.
    return stripped.length > 0 ? stripped : s;
};

/** Trailing quote token, defaulting to USDT for a bare base ("BTC" → USDT). */
/**
 * `baseOf` for typed names, also as other exchanges write them (BTC-USDT-SWAP, BTCUSDT.P, BTC/USDT:USDT,
 * BINANCE:BTCUSDT).
 */
export const askedCoin = (input: string): string => {
    const s = (input ?? '').trim();
    const pair = s.includes('/') ? s.replace(/:.*$/, '') : s.replace(/^.*:/, '');
    return baseOf(pair.replace(/(?<=\w)([-_]SWAP|\.P|[-_.]?PERP)$/i, ''));
};

export const quoteOf = (input: string): string => {
    const s = fullSymbol(input);
    for (const q of QUOTE_SUFFIXES) if (s.endsWith(q) && s.length > q.length) return q;
    return 'USDT';
};

/** {base}/{quote} for display: "BTCUSDT" → "BTC/USDT"; a bare "BTC" → "BTC". */
export const display = (input: string): string => {
    const s = fullSymbol(input);
    for (const q of QUOTE_SUFFIXES) {
        if (s.endsWith(q) && s.length > q.length) return `${s.slice(0, s.length - q.length)}/${q}`;
    }
    return s;
};

/** One structured read of a symbol for code that needs base + quote together. */
