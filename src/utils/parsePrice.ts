/**
 * THE one price parser: the price a level string names, or NaN when it names
 * none. A zone ("3210 - 3220", "84,200 to 84,300 USDT") resolves to its
 * midpoint so entry-relative math uses one value everywhere.
 *
 * It finds every whole number first, then decides what each one is. One pattern
 * over the whole string could cut a number short to make itself fit: "84200 -
 * 84300 USDT" came out as 46315, the midpoint of 84200 and 8430.
 *
 * The word beside a number is not enough to rule it out. "2 closes" is a count,
 * but "83,000 candle close" is a price, so the size of the number counts too. A
 * number that could be either is used only when the text has nothing better.
 *
 * A leaf with no imports, so the trade-analysis schema can use it without
 * importing analysisUtils (which imports the schema and re-exports this).
 */
const NUMBER = /(?<![a-z\d.])\.\d+(?:e[+-]?\d+(?![a-z\d]))?|(?<!\d)(?<!\d[.,])\d+(?:,\d{2,3}(?!\d))*(?:\.\d+)?(?:e[+-]?\d+(?![a-z\d]))?/gi;
/** Currency words, dates ("2026-12-20") and clock times ("09:30"). */
const NOT_PRICE_TEXT = /usd[tc]?|[$₮€£]|(?<!\d)20\d\d-\d\d?-\d\d?(?!\d)|(?<![\d:])\d\d:[0-5]\d(?![\d:])/gi;
const THOUSANDS = /^k(?![a-z\d])/i;

const PERCENT = /^\s?%/;
/** "4h", "15m", "1D", glued to the number. */
const TIMEFRAME = /^(?:mo|[mhdw])(?![a-z\d&])/i;
/** "2R", "1.5x", "2 ATR". Not "15 R:R 2", where 15 is the price. */
const MULTIPLE = /^(?:[x×](?![a-z\d])|\s?(?:[x×]\s?)?atrs?(?![a-z\d])|\s?r(?![a-z\d:&/]))/i;
const MAX_MULTIPLE = 20;
/** "4-hour", "15 min", "2 closes", "2 daily closes", "3-day". */
const COUNT = /^(?:[\s-]?(?:(?:daily|weekly|hourly|full|clean|\d+[mhdw])\s)?(?:hours?|hrs?|h|minutes?|mins?|days|weeks|months|bars|candles|closes|touches|retests|sessions|consecutive|straight|successive)|-(?:day|week|month|bar|candle))(?![a-z\d&])/i;
/** "200 EMA", "21 day MA": the usual periods name an average, not a price. */
const COMMON_PERIODS = new Set([5, 7, 8, 9, 10, 12, 13, 14, 20, 21, 25, 26, 30, 34, 50, 55, 89, 99, 100, 144, 150, 200, 233, 250, 365]);
const PERIOD = /^\s?(?:(?:day|week|hour)\s)?(?:[esw]?ma|rsi)(?![a-z\d])/i;
/** "52 week low 84,200", but also a coin at 95 and its "95 day low". */
const MAYBE_COUNT = /^\s?(?:day|week|month|bar|candle)(?![a-z\d])/i;
/** "2025 high 109,000", but also ETH at 2025. */
const MAYBE_YEAR = /^\s(?:ath|atl|cycle|high|low|open|close)(?![a-z])/i;
/** "Target 2 at 95", but also "Target 6" for a coin at 5.80. */
const LIST_LABEL = /(?:tp|profit|target|entry|limit|leg|wave|phase|day|step|part)\s?#?$/i;
/** "1000PEPE", "1INCH", "2nd": the number belongs to the word it is glued to. */
const PART_OF_WORD = /^(?:[a-z]{3,}|st|nd|rd|th)/i;
/** "0.618 fib", "fib 0.618". */
const FIB = /^\s?(?:fib|retrace)/i;
const FIB_BEFORE = /(?:fib|retrace)[a-z]*[\s(:]*$/i;
/** "R:R 2.5", "risk reward 1:3": the number is the ratio. */
const RATIO_BEFORE = /(?:(?<![a-z])r\s?:?\s?r|risk.{0,4}reward)[\s:]*(?:\d+(?:\.\d+)?\s?:\s?)?$/i;
const RATIO = /^:\d{1,2}(?:\.\d+)?(?![\d.,]*\d)/;
const RATIO_END = /(?:^|[^a-z\d.,])\d{1,2}:$/i;
/** "TP 1: 88000", "1) 88000", "1. $88,000". */
const LIST_NUMBER = /^(?:\s?[:)]\s*|\.\s+)\d/;
/** "EMA 200", "RSI 30". In "200 EMA (138)" the period is given, so 138 is the price. */
const INDICATOR_BEFORE = /(?<!\d\s?[a-z]{0,2})(?:ma|rsi|adx|atr)[\s(]*$/i;
/** The rest of a clause about the thing just named. "RSI divergence and a close
 *  below 83,000" and "RSI weak: close below 93" have moved on to the price. */
const NEW_CLAUSE = '(?<![a-z])(?:and|with|then|or|but|while|plus|after|as|when|price|divergence|on (?:an? |the )?(?:[a-z0-9]+ )?close)(?![a-z])|\\.\\s|:(?!\\s*\\d)|[,;+&]';
const SAME_CLAUSE = `(?:(?!${NEW_CLAUSE})[^])*$`;
/** "RSI closes above 70", "Funding flips > 0.01": what is measured, and the range
 *  it runs in. Out of range is a price: "RSI bounce fails at 83,000". Volume and
 *  open interest are left out, because "a volume close below 83,000" is a price. */
const MEASURES = ([
    ['rsi|mfi|adx|stoch(?:astic)?|vix|dominance|btc\\.?d', 5, 100],
    ['dxy', 70, 130],
    ['funding', 0, 1],
    ['(?:long.short|l/s|put.call|taker) ratio', 0, 10],
] as const).map(([name, min, max]) => ({ before: new RegExp(`(?<![a-z])(?:${name})(?![a-z])${SAME_CLAUSE}`, 'i'), min, max }));
/** "2.1B" of open interest. Millions read as "m" are already a timeframe. */
const BILLIONS = /^\s?(?:bn?|billion)(?![a-z\d])/i;
const TIMEFRAME_BEFORE = /(?:^|[^a-z])[mhdw]$/i;

/** 'maybe' is a price unless the text also has one of another size. */
type Reading = 'price' | 'maybe' | 'no';

const readingOf = (before: string, digits: string, value: number, after: string): Reading => {
    if (PERCENT.test(after) || TIMEFRAME.test(after) || BILLIONS.test(after) || RATIO_BEFORE.test(before) || PART_OF_WORD.test(after)) return 'no';
    if (MEASURES.some((m) => value >= m.min && value <= m.max && m.before.test(before))) return 'no';
    if (value <= MAX_MULTIPLE && (MULTIPLE.test(after) || FIB.test(after) || FIB_BEFORE.test(before) || RATIO.test(after) || RATIO_END.test(before))) return 'no';
    if (/^20[0-3]\d$/.test(digits) && MAYBE_YEAR.test(after)) return 'maybe';
    if (!/^\d{1,3}$/.test(digits)) return 'price';
    // From here on, a whole number of one to three digits.
    const single = digits.length === 1;
    if (COUNT.test(after) || INDICATOR_BEFORE.test(before) || (single && LIST_NUMBER.test(after))) return 'no';
    if (/[a-z]$/i.test(before)) return single || (digits.length === 2 && TIMEFRAME_BEFORE.test(before)) ? 'no' : 'maybe';
    if (PERIOD.test(after)) return COMMON_PERIODS.has(value) ? 'no' : 'price';
    if (value === 52 && /^[\s-]?w(?:ee)?k/i.test(after)) return 'no';
    return MAYBE_COUNT.test(after) || (single && LIST_LABEL.test(before)) ? 'maybe' : 'price';
};

/** How much text before a number can decide what it is. */
const LOOK_BACK = 80;

interface PriceToken { value: number; thousands: boolean; start: number; end: number; reading: Reading }

/** Every number in the text, each with what it looks like on its own. */
const numberTokens = (text: string): PriceToken[] =>
    [...text.matchAll(NUMBER)].map((found): PriceToken => {
        const digits = found[0].replace(/,/g, '');
        const end = found.index + found[0].length;
        const thousands = THOUSANDS.test(text.slice(end));
        const value = parseFloat(digits) * (thousands ? 1000 : 1);
        return { value, thousands, start: found.index, end: end + (thousands ? 1 : 0), reading: readingOf(text.slice(Math.max(0, found.index - LOOK_BACK), found.index), digits, value, text.slice(end)) };
    });

const priceTokens = (text: string): PriceToken[] => {
    const tokens = numberTokens(text);
    const prices = tokens.filter((token) => token.reading === 'price');
    // "138 candle close, 137.5 wick" is one coin's prices, so 138 is a price
    // too. "52 week low 84,200" is not: 52 is nowhere near it.
    const maybe = tokens.find((token) => token.reading === 'maybe');
    if (maybe && (!prices[0] || (maybe.start < prices[0].start && isZone(maybe.value, prices[0].value)))) return [maybe, ...prices];
    return prices;
};

/** Bold marks and "about" signs may sit around the dash. */
const ZONE_JOIN = /^[\s*_`]*(?:[-‐‑‒–—−~]|(?:up )?to)[\s*_`~≈]*$/i;
const LIST_JOIN = /^[\s*_`]*(?:->|[/,&→]|and|or)[\s*_`]*$/i;
const BETWEEN_JOIN = /^[\s*_`]*and[\s*_`]*$/i;
/** Whether two ends make one zone. "84200-300" is a shortened end, not a fall to 300. */
const isZone = (from: number, to: number): boolean => from > 0 && (to >= from ? to <= from * 3 : from <= to * 1.5);
/** Drops float noise: 84.2 * 1000 is 84200.00000000001 on some inputs. */
const clean = (value: number): number => Number(value.toPrecision(15));

/** Blanked, not removed, so a position is the same in both texts. */
const blankNonPrices = (raw: string): string => raw.replace(NOT_PRICE_TEXT, (word) => ' '.repeat(word.length));

/** The price a text names (with both ends, when it is a zone) and the part of
 *  the text that reads back as that price, or null. */
export const readPrice = (level: string): { value: number; low: number; high: number; text: string } | null => {
    if (!level) return null;
    // An old saved row can hold a number where the type says text.
    const raw = String(level);
    const text = blankNonPrices(raw);
    const [first, second] = priceTokens(text);
    if (!first) return null;
    if (second) {
        const join = text.slice(first.end, second.start);
        const between = BETWEEN_JOIN.test(join) ? text.search(/between/i) : -1;
        // "93,800 / 94,200" is a zone; two prices further apart are two levels.
        const listedZone = LIST_JOIN.test(join) && Math.abs(second.value - first.value) <= first.value * 0.01;
        if (ZONE_JOIN.test(join) || listedZone || (between >= 0 && between < first.start)) {
            // "84.2 - 84.4k": the k belongs to both ends.
            const from = !first.thousands && second.thousands && !isZone(first.value, second.value) ? first.value * 1000 : first.value;
            if (isZone(from, second.value)) return { value: clean((from + second.value) / 2), low: clean(Math.min(from, second.value)), high: clean(Math.max(from, second.value)), text: raw.slice(between >= 0 ? between : first.start, second.end) };
        }
    }
    // A minus is a sign only when it starts the text and touches the number:
    // "-100" is negative, "SL -83,000" is not.
    const negative = /^[\s(]*-$/.test(text.slice(0, first.start));
    const value = clean(negative ? -first.value : first.value);
    return { value, low: value, high: value, text: raw.slice(first.start - (negative ? 1 : 0), first.end) };
};

/** How close to the anchor a number must be to be a price on sight. */
const NEAR_SHARE = 0.1;

/**
 * The price a text names, read with a price of the same coin at hand. In "Below
 * 93 daily closes" the words say 93 is a count; next to an entry of 95 it is
 * the level. NaN when the text names no price either way.
 */
export const parsePriceNear = (level: string, anchor: number): number => {
    const distance = (value: number): number => Math.abs(value - anchor) / anchor;
    const read = parsePrice(level);
    if (!level || !(anchor > 0) || distance(read) <= NEAR_SHARE) return read;
    const near = numberTokens(blankNonPrices(String(level))).filter((token) => distance(token.value) <= NEAR_SHARE);
    return near[0] ? clean(near[0].value) : read;
};

export const parsePrice = (priceStr: string): number => readPrice(priceStr)?.value ?? NaN;
