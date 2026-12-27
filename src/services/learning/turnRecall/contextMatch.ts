/** Scores how well a text fits what the trader is looking at now: the coin, the session and the regime. */

export interface TurnContext {
    symbol?: string | null;
    session?: string | null;
    regime?: string | null;
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const containsWord = (text: string, word: string): boolean => {
    if (!word) return false;
    const re = new RegExp(`(^|[^a-z0-9])${escapeRegex(word)}([^a-z0-9]|$)`, 'i');
    return re.test(text);
};

const normalizeSymbolTokens = (raw: string | null | undefined): string[] => {
    if (typeof raw !== 'string') return [];
    const upper = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!upper) return [];
    const tokens = [upper.toLowerCase()];
    for (const suffix of ['USDT', 'USDC', 'BUSD', 'PERP']) {
        if (upper.length > suffix.length && upper.endsWith(suffix)) {
            tokens.push(upper.slice(0, -suffix.length).toLowerCase());
        }
    }
    return [...new Set(tokens)].filter(t => t.length >= 2);
};

const normalizeSessionTokens = (raw: string | null | undefined): string[] => {
    if (typeof raw !== 'string') return [];
    const s = raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
    if (!s) return [];
    if (s === 'newyork' || s === 'ny') return ['newyork', 'new york', 'ny'];
    if (s === 'london') return ['london'];
    if (s === 'asia') return ['asia'];
    if (s === 'late') return ['late'];
    return [raw.trim().toLowerCase()];
};

const normalizeRegimeTokens = (raw: string | null | undefined): string[] => {
    if (typeof raw !== 'string') return [];
    const head = raw.trim().toLowerCase().split(':')[0]?.trim() ?? '';
    if (!head) return [];
    if (head === 'range' || head === 'ranging') return ['range', 'ranging', 'chop'];
    if (head === 'chop' || head === 'choppy') return ['chop', 'choppy', 'range'];
    if (head === 'trend' || head === 'trending') return ['trend', 'trending'];
    if (head === 'bull' || head === 'bullish') return ['bull', 'bullish', 'uptrend'];
    if (head === 'bear' || head === 'bearish') return ['bear', 'bearish', 'downtrend'];
    return [head];
};

/** The words that stand for each part of the context. */
export interface ContextWords {
    symbol: string[];
    session: string[];
    regime: string[];
}

/** Null when nothing is known about the context. */
export const contextWords = ({ symbol, session, regime }: TurnContext): ContextWords | null => {
    const words = {
        symbol: normalizeSymbolTokens(symbol),
        session: normalizeSessionTokens(session),
        regime: normalizeRegimeTokens(regime),
    };
    return words.symbol.length + words.session.length + words.regime.length > 0 ? words : null;
};

export interface ContextMatch {
    score: number;
    matchedTerms: string[];
}

/** `about` holds what is known about the item besides its text. The coin counts most. */
export const matchContext = (words: ContextWords, text: string, about: TurnContext = {}): ContextMatch => {
    const mentions = (part: keyof ContextWords): boolean =>
        words[part].some(word => containsWord(about[part] ?? '', word) || containsWord(text, word));
    const match: ContextMatch = { score: 0, matchedTerms: [] };
    if (mentions('symbol')) {
        match.score += 3;
        match.matchedTerms.push(`symbol:${words.symbol[0].toUpperCase()}`);
    }
    if (mentions('session')) {
        match.score += 2;
        match.matchedTerms.push(`session:${words.session[0]}`);
    }
    if (mentions('regime')) {
        match.score += 2;
        match.matchedTerms.push(`regime:${words.regime[0]}`);
    }
    return match;
};

export const clipSnippet = (text: string, maxLen = 220): string => {
    const flat = text.replace(/\s+/g, ' ').trim();
    if (flat.length <= maxLen) return flat;
    return `${flat.slice(0, maxLen - 1).trimEnd()}…`;
};
