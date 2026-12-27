/** Finds coin and pattern in a message, before there is an analysis. For chats and bots. */

import { COMMON_WORDS } from '../constants/commonWords';

/** 'BTCUSDT', 'BTC/USDT' → 'BTC'. Undefined when it is an ordinary word. */
export const mineCoinFromPrompt = (prompt: string): string | undefined => {
    const raw = prompt.match(/\b([A-Z]{2,10})(?:USDT?)?/)?.[1]?.toUpperCase();
    if (!raw || COMMON_WORDS.includes(raw)) return undefined;
    return raw;
};

/** The pattern family named in the text, to find fitting memories. Undefined when there is none. */
export const minePatternFromPrompt = (prompt: string): string | undefined => {
    const p = prompt.toUpperCase();
    if (p.includes('FAMILY A') || p.includes('EXHAUSTION') || p.includes('TRAP') || p.includes('FAKEOUT')) return 'Family A';
    if (p.includes('FAMILY B') || p.includes('REVERSAL')) return 'Family B';
    if (p.includes('FAMILY C') || p.includes('CONTINUATION')) return 'Family C';
    if (p.includes('OMEGA') || p.includes('MOMENTUM')) return 'Family Omega';
    return undefined;
};

/** The direction the user asked about, or Neutral when they did not say. */
export const mineDirectionFromPrompt = (prompt: string): 'Long' | 'Short' | 'Neutral' => {
    const lower = prompt.toLowerCase();
    return lower.includes('long') ? 'Long' : lower.includes('short') ? 'Short' : 'Neutral';
};
