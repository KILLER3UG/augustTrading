/** Did an answer about the live market actually look at it? Shared by the Chat surface and the dock. */

// A model that answers "what is the price" from memory looks just like one that checked. So code, not
// the model, decides when a message needs a market read and when to warn that none happened.

/** Phrases that ask about the live market. Kept short and literal: a greeting or an opinion must not
 *  be forced into a tool turn by a stray word. */
const MARKET_GROUNDING_PHRASES: readonly string[] = [
    'scan', 'screener', 'screen for', 'top setups', 'best setups', 'find setups', 'setups',
    'current price', 'live price', 'price now', 'price of', 'how much is',
    'rsi', 'ema', 'macd', 'indicator', 'indicators',
    'order book', 'derivatives', 'funding rate', 'open interest', 'liquidations',
    'key levels', 'market packet', 'market structure', 'check the tape', 'look up',
];

const escapeForMatcher = (phrase: string): string => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const MARKET_GROUNDING_MATCHERS: readonly RegExp[] = MARKET_GROUNDING_PHRASES.map(
    phrase => new RegExp(`(^|[^a-z0-9])${escapeForMatcher(phrase)}([^a-z0-9]|$)`),
);

/** True when the trader's own message asks about the live market. */
export const promptNeedsMarketGrounding = (prompt: string): boolean => {
    const text = (prompt ?? '').toLowerCase();
    return text.trim().length > 0 && MARKET_GROUNDING_MATCHERS.some(re => re.test(text));
};

/** Must this turn read the market? Yes for a Full analysis press or a message that asks for it. */
export const shouldRequireTools = (prompt: string, fullAnalysis: boolean): boolean =>
    fullAnalysis === true || promptNeedsMarketGrounding(prompt);

/** Added to the prompt when the turn must read the market. */
export const FULL_ANALYSIS_MANDATE =
    "\n\nFULL ANALYSIS REQUESTED: this turn is not a conversation, it is a reading. Call the market tools (price, book, derivatives, indicators, the trader's own log) before you state a number, and finish with present_trade if you have a plan. If you call nothing, say plainly that you did not look anything up.";

export const applyGroundingMandate = (systemText: string, requireTools: boolean): string =>
    requireTools ? `${systemText}${FULL_ANALYSIS_MANDATE}` : systemText;

/** Shown when a Full analysis called no market tool. */
export const FULL_ANALYSIS_NOTHING_LOOKED_UP_NOTICE =
    'FULL ANALYSIS, NOTHING LOOKED UP: this turn called no market tool, so every number in it is the model’s own memory. Re-ask, or check the chart.';

/** Shown when an ordinary answer states market numbers it never looked up. */
export const UNGROUNDED_CLAIM_NOTICE =
    'UNGROUNDED CLAIM: this turn called no market tool, yet it states live prices, setups or indicators. Those numbers are the model’s own memory, not the market. Re-ask with Full analysis, or check the chart.';

/** Shown when the answer says it drew on the chart but called no drawing tool. */
export const UNGROUNDED_DRAW_CLAIM_NOTICE =
    'CHART NOT UPDATED: this model claimed to draw or mark levels on your chart without calling any drawing tool — zero lines were added. Re-ask explicitly or switch to a stronger tool-calling model.';

const UNGROUNDED_DRAW_CLAIM_MATCHER =
    /\b(?:\d+\s+lines?\s+(?:are|is)\s+(?:now\s+)?(?:live|marked|drawn|plotted|applied)\s+on\s+(?:your|the)\s+(?:\w+\s+)?chart|(?:i(?:'ve|\s+have)?|just)\s+(?:marked|drawn|plotted|re-?applied|placed|added)\s+(?:those|these|the|\d+)\s+(?:levels?|lines?|zones?|marks?)\s+on\s+(?:your|the)\s+(?:\w+\s+)?chart|re-?applied\s+(?:them|the\s+levels?|the\s+marks?)\s+(?:now|to\s+(?:your|the)\s+chart))\b/i;

export const looksLikeUngroundedDrawClaim = (answer: string): boolean =>
    UNGROUNDED_DRAW_CLAIM_MATCHER.test(answer ?? '');

export const chartDrawGroundingNotice = (args: {
    sawDrawTool: boolean;
    interrupted: boolean;
    answer: string;
}): string | null => {
    if (args.interrupted || args.sawDrawTool) return null;
    return looksLikeUngroundedDrawClaim(args.answer) ? UNGROUNDED_DRAW_CLAIM_NOTICE : null;
};

/** Text that reads like a market result: a finished scan, a level with a number, or a symbol with a
 *  price. Talk about the market in general does not match. */
const UNGROUNDED_CLAIM_MATCHER =
    /\b(scan|screener|screen)\b[^.\n]{0,40}\b(complete|done|finished|results?)\b|\b(top|best)\s+setups?\b|\b(?:entry|stop[\s-]?loss|take[\s-]?profit|rsi)\b[^.\n]{0,24}\d|\b[a-z]{2,10}(?:usdt|usdc|busd|btc|eth)\b[^.\n]{0,60}\b\d[\d,]*(?:\.\d+)?\b/;

export const looksLikeUngroundedMarketClaim = (answer: string): boolean =>
    UNGROUNDED_CLAIM_MATCHER.test((answer ?? '').replace(/\[chart manifest[^\]]*\]/gi, '').toLowerCase());

export interface GroundingNoticeArgs {
    /** The trader pressed Full analysis. */
    fullAnalysis: boolean;
    /** The turn was told it must read the market. */
    requireTools: boolean;
    /** It did read the market. */
    sawMarketTool: boolean;
    /** The trader stopped it, so there is nothing to flag. */
    interrupted: boolean;
    /** The finished answer. */
    answer: string;
}

/** The warning a finished answer needs about unchecked market numbers, or null. A Full analysis that
 *  looked nothing up is always flagged; an ordinary answer only when it states market numbers. */
export const groundingNotice = (args: GroundingNoticeArgs): string | null => {
    if (args.interrupted || args.sawMarketTool) return null;
    const fabricated = looksLikeUngroundedMarketClaim(args.answer);
    if (args.fullAnalysis) {
        return fabricated
            ? `${FULL_ANALYSIS_NOTHING_LOOKED_UP_NOTICE} UNGROUNDED CLAIM: those numbers were never looked up — treat them as invented.`
            : FULL_ANALYSIS_NOTHING_LOOKED_UP_NOTICE;
    }
    return fabricated ? UNGROUNDED_CLAIM_NOTICE : null;
};
