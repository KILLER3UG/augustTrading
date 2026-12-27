/** The trader's latest closed trades and their lessons, as a prompt block: first the same coin, then other coins. */

import { LoggedTrade, TradeOutcome } from '../../types';

const TRADES_PER_GROUP = 3;
const LESSON_MAX_CHARS = 140;
/** A win or loss of this many percent is marked as big, so that the model gives it more weight. */
const BIG_RESULT_PERCENT = 2;

const baseCoin = (symbol: string): string => symbol.replace(/USDT|USD|PERP/gi, '').toUpperCase();

/** A lesson counts from the time it was written, or else from the trade's own time. Without a date it is left out. */
const isKnownBy = (trade: LoggedTrade, asOfMs: number | undefined): boolean =>
    asOfMs === undefined || Date.parse(trade.postMortemCreatedAt ?? trade.timestamp ?? '') <= asOfMs;

const tradeLine = (trade: LoggedTrade): string => {
    const { analysis, pnlPercent } = trade;
    const measured = typeof pnlPercent === 'number';
    const pnl = measured ? ` (${pnlPercent > 0 ? '+' : ''}${pnlPercent}%)` : '';
    const big = measured && Math.abs(pnlPercent) >= BIG_RESULT_PERCENT ? (pnlPercent > 0 ? ' ✅ BIG WIN' : ' ⚠️ BIG LOSS') : '';
    const lesson = (trade.postMortem ?? '').replace(/\s+/g, ' ').trim().slice(0, LESSON_MAX_CHARS);
    const date = new Date(trade.timestamp).toLocaleDateString();
    return `- ${date} · ${analysis?.coinName ?? '?'} ${analysis?.direction ?? '?'}${pnl}${big}${lesson ? ` — ${lesson}` : ''}`;
};

/** With `asOfMs`, nothing that was written after that time is shown, so a replay cannot see the future. */
export const buildDecisionReflectionContext = (trades: LoggedTrade[], symbol?: string | null, asOfMs?: number): string => {
    const closed = trades.filter(t => (t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS) && isKnownBy(t, asOfMs));
    if (closed.length === 0) return '';
    const base = symbol ? baseCoin(symbol) : null;
    const isSameCoin = (t: LoggedTrade): boolean => Boolean(base) && baseCoin(t.analysis?.coinName ?? '') === base;
    const rows = [
        ...closed.filter(isSameCoin).slice(-TRADES_PER_GROUP),
        ...closed.filter(t => !isSameCoin(t)).slice(-TRADES_PER_GROUP),
    ].map(tradeLine);
    return `
 **RECENT TRADING DECISIONS (LEARN FROM THESE — the user's ACTUAL outcomes${base ? ` on ${base}` : ''}):**
${rows.join('\n')}

**INSTRUCTION:** Reference these outcomes when relevant (e.g. a past loss on this coin with the same setup). They are CONTEXT, not a veto — the current setup's own evidence always wins. Never fabricate outcomes that are not listed.`;
};
