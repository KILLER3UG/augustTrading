/**
 * replyPlausibility — a deterministic check on what a PROSE answer says.
 *
 * WHY. The harness checks a formal plan (`present_trade`, `emit_signal`) in
 * code, and `groundingNotice` flags an answer that looked nothing up. Nothing
 * checked the numbers in a prose answer that DID call tools: a local 2B model
 * (O-161, 2026-12-04) ran its tools and still wrote "Buy short", a stop on the
 * wrong side and a target 90% below the live price, and the reply read as
 * analysis. This is the cheapest honest guard: four rules that stay silent
 * unless something is plainly wrong, one notice on the row, never a rewrite.
 *
 *  1. A direction that contradicts itself ("buy short", "sell long").
 *  2. An entry / stop / target whose stop or nearest target sits on the wrong
 *     side for the stated direction — judged by the canonical
 *     `utils/riskReward` › `plannedRiskRewardSigned`, not a second formula.
 *  3. A LABELLED level (entry, stop, target, TP/SL, support, resistance,
 *     invalidation) more than `PLAUSIBILITY_BAND` from the live mark. Skipped
 *     when the answer names another coin, so ETH levels on a BTC chart are not
 *     flagged.
 *  4. Confidence as a bare number ("0.65", "65%") with no ladder word.
 *
 * Pure: no store, no network. The caller passes the mark it already read.
 */
import { plannedRiskRewardSigned } from '../../utils/riskReward';

/** A labelled level further than this fraction from the mark is implausible
 *  for a plan on this chart (a dropped digit, a hallucinated scale). */
const PLAUSIBILITY_BAND = 0.3;

/** Rows show this prefix; `utils/turnStatus` reads it as a harness notice. */
export const PLAUSIBILITY_NOTICE_PREFIX = 'PLAUSIBILITY CHECK';

const NUM = String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)`;
const LABEL = String.raw`(entry|stop[\s-]?loss|stop|sl|invalidation|target|tp\d?|take[\s-]?profit|support|resistance)`;
/** An ordinal after the label ("Target 1: 53,000", "Entry #2 -") is skipped. */
const ORDINAL = String.raw`(?:\s*#?\d(?![\d.,]*\d)\s*[:.)\-]?)?`;
/** What a number next to a label is when it is NOT a price. */
const NOT_A_PRICE = String.raw`(?![\d.,]*\s*(?:%|r\b|x\b|atr|:\d|[mhdw]\b|candles?|closes?|bars?|hours?|days?|minutes?|sessions?|times?|ticks?|levels?|points?|pts?\b|pips?\b|bps|sigma|std))`;
/** A label, an optional ordinal, up to 24 non-digit characters ("price:",
 *  "=", "at ~"), then a number that is a price, not a count or a ratio. Digits
 *  glued to a letter, or in an id like "#D20", are a name ("my stop line, #D20"), never a price. */
const LEVEL_RE = new RegExp(String.raw`\b${LABEL}\b${ORDINAL}[^\d\n]{0,24}?(?<!#[a-z]{1,2})${NUM}${NOT_A_PRICE}`, 'gi');

const toNumber = (raw: string): number => Number(raw.replace(/,/g, ''));

interface LabelledLevel {
    label: string;
    value: number;
}

/** Every labelled level in the answer, in order. */
export const labelledLevels = (answer: string): LabelledLevel[] => {
    const out: LabelledLevel[] = [];
    for (const m of answer.matchAll(LEVEL_RE)) {
        const value = toNumber(m[2]);
        if (Number.isFinite(value) && value > 0) out.push({ label: m[1].toLowerCase().replace(/[\s-]+/g, ' '), value });
    }
    return out;
};

const kindOf = (label: string): 'entry' | 'stop' | 'target' | 'other' =>
    label === 'entry' ? 'entry'
        : /^(stop|stop loss|sl|invalidation)$/.test(label) ? 'stop'
            : /^(target|tp\d?|take profit)$/.test(label) ? 'target'
                : 'other';

const CONTRADICTION_RE = /\bbuy\s+(?:a\s+)?short\b|\bsell\s+(?:a\s+)?long\b/i;
const TICKER_RE = /\b([A-Z0-9]{2,12})(?:USDT|USDC|USD|PERP)\b|\b(BTC|ETH|SOL|XRP|DOGE|BNB|ADA|AVAX|LINK|DOT|LTC|TRX|TON|SUI|PEPE)\b/g;

/** The base coins an answer names (BTCUSDT → BTC). */
const coinsNamed = (answer: string): Set<string> => {
    const out = new Set<string>();
    for (const m of answer.matchAll(TICKER_RE)) out.add((m[1] ?? m[2]).toUpperCase());
    return out;
};

const baseOf = (symbol: string): string => symbol.toUpperCase().replace(/[-_/]?(USDT|USDC|USD|PERP|SWAP)+$/g, '').replace(/[-_/]/g, '');

const stated = (answer: string): 'Long' | 'Short' | null => {
    // "short-term" / "longer" are horizons, not directions.
    const longs = (answer.match(/\blong\b(?![-\s]?term)/gi) ?? []).length;
    const shorts = (answer.match(/\bshort\b(?![-\s]?term)/gi) ?? []).length;
    if (longs > 0 && shorts === 0) return 'Long';
    if (shorts > 0 && longs === 0) return 'Short';
    return null;
};

const fmt = (n: number): string => n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 2 : 6 });

interface PlausibilityInput {
    answer: string;
    /** The live mark for the chart's symbol, or null when none was read. */
    mark: number | null;
    /** The chart's symbol (BTCUSDT): the coin the levels are judged against. */
    symbol?: string | null;
}

/** The issues found, plain words, at most three. Empty means nothing to say. */
export const plausibilityIssues = ({ answer, mark, symbol }: PlausibilityInput): string[] => {
    const text = answer ?? '';
    if (!text.trim()) return [];
    const issues: string[] = [];

    const contradiction = CONTRADICTION_RE.exec(text);
    if (contradiction) issues.push(`"${contradiction[0]}" names both directions at once`);

    const levels = labelledLevels(text);
    const entry = levels.find(l => kindOf(l.label) === 'entry');
    const stop = levels.find(l => kindOf(l.label) === 'stop');
    const targets = levels.filter(l => kindOf(l.label) === 'target').map(l => l.value);
    const direction = stated(text);
    if (entry && stop && targets.length > 0 && direction) {
        const rr = plannedRiskRewardSigned({ entry: entry.value, stopLoss: stop.value, takeProfits: targets, direction });
        if (rr.inverted) {
            issues.push(`for a ${direction.toLowerCase()}, the stop ${fmt(stop.value)} or the target sits on the wrong side of the entry ${fmt(entry.value)}`);
        }
    }

    const base = symbol ? baseOf(symbol) : '';
    const others = [...coinsNamed(text)].filter(c => c !== base);
    if (typeof mark === 'number' && Number.isFinite(mark) && mark > 0 && others.length === 0) {
        const far = levels.find(l => Math.abs(l.value / mark - 1) > PLAUSIBILITY_BAND);
        if (far) {
            const pct = Math.round(Math.abs(far.value / mark - 1) * 100);
            issues.push(`${far.label} ${fmt(far.value)} is ${pct}% ${far.value < mark ? 'below' : 'above'} the live price ${fmt(mark)}`);
        }
    }

    const conf = /\bconfidence\b[^.\n]{0,12}?(\d{1,3}(?:\.\d+)?\s*%|0?\.\d+)/i.exec(text);
    if (conf) {
        const sentence = text.slice(Math.max(0, conf.index), conf.index + 40);
        if (!/\b(high|medium|low)\b/i.test(sentence)) issues.push(`confidence is a bare ${conf[1].trim()} with no ladder word (High, Medium or Low)`);
    }
    return issues.slice(0, 3);
};

/** The one notice for the row, or null. */
export const plausibilityNotice = (input: PlausibilityInput & { interrupted?: boolean }): string | null => {
    if (input.interrupted) return null;
    const issues = plausibilityIssues(input);
    if (issues.length === 0) return null;
    return `${PLAUSIBILITY_NOTICE_PREFIX}: ${issues.join('; ')}. Code checked these against the live price and the direction; treat this answer's levels as unverified.`;
};
