/** Finds the coin a message or a plan is about. */

import { normalizeSymbol } from './symbols';

const COMMON_COINS = [
    'BTC', 'ETH', 'BNB', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'DOT', 'MATIC', 'LINK', 'ATOM',
    'LTC', 'UNI', 'APT', 'ARB', 'OP', 'SUI', 'PEPE', 'SHIB', 'WIF', 'BONK', 'FLOKI',
];

const PHRASES = [
    /ANALYZE\s+([A-Z]{2,10})/,
    /([A-Z]{2,10})\/USDT/,
    /([A-Z]{2,10})\s+CHART/,
    /([A-Z]{2,10})\s+ANALYSIS/,
];

/** Words the phrases above would take for a coin, as in "analyze the market". */
const NOT_COINS = new Set([
    'THE', 'AND', 'FOR', 'THIS', 'THAT', 'WITH', 'FROM', 'YOUR', 'YOU', 'ARE', 'WAS', 'NOT',
    'BUT', 'ALL', 'ANY', 'CAN', 'HAS', 'HAVE', 'INTO', 'ITS', 'JUST', 'LIKE', 'MORE', 'MOST',
    'NEW', 'NOW', 'ONLY', 'OUT', 'OVER', 'SOME', 'SUCH', 'THAN', 'THEN', 'THEM', 'THERE',
    'THESE', 'THEY', 'WERE', 'WHAT', 'WHEN', 'WHERE', 'WHICH', 'WHILE', 'WHO', 'WHY', 'WILL',
]);

/** A well-known coin wins, in the order of the list above. Otherwise the coin comes from the wording. */
export const extractSymbolFromPrompt = (prompt: string): string | null => {
    const text = prompt.toUpperCase();
    // Whole words only, so "method" is not ETH and "console" is not SOL.
    const known = COMMON_COINS.find(coin => new RegExp(`(?<![A-Z0-9])${coin}(?:USDT)?(?![A-Z0-9])`).test(text));
    if (known) return `${known}USDT`;

    for (const phrase of PHRASES) {
        const word = text.match(phrase)?.[1];
        if (word && !NOT_COINS.has(word)) return `${word}USDT`;
    }
    return null;
};

/** The trading pair of a plan, or null when the plan names no coin. */
export const symbolOfPlan = ({ coinName }: { coinName?: string }): string | null => {
    const coin = coinName?.toUpperCase().trim();
    // Without a plain "USD" at the end: `normalizeSymbol` would make BTCUSDUSDT of BTCUSD.
    return coin ? normalizeSymbol(coin.endsWith('USD') ? coin.slice(0, -3) : coin) : null;
};

/** The coin of the first text that names one. */
export const resolveDefaultSymbol = (...texts: Array<string | null | undefined>): string | null => {
    for (const text of texts) {
        const symbol = text ? extractSymbolFromPrompt(text) : null;
        if (symbol) return symbol;
    }
    return null;
};
