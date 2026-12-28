/** Plans and trades that belong to a chat. */

import type { OpenTradeRow } from '../chatSessionTypes';
import type { TradeProposal } from '../proposedTrade';
import { commit, mutate, sessionOrActive } from './changes';
import { ensureLoaded } from './saving';
import { state } from './state';

/** A short line such as "trade logged". Null when there is no such chat. */
export const addChatSystemEntry = (text: string, sid?: string): string | null => {
    const session = sessionOrActive(sid);
    if (!session) return null;
    const id = `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    mutate(session.id, s => ({ ...s, entries: [...s.entries, { id, role: 'ai', text: '', tools: [text], notice: true }] }));
    return id;
};

/** For a trade logged from this chat, so that the model knows its own calls. */
export const addOpenTrade = (row: OpenTradeRow, sid?: string): void => {
    const session = sessionOrActive(sid);
    if (!session) return;
    mutate(session.id, s => ({
        ...s,
        openTrades: { ...s.openTrades, [row.tradeId]: row },
        loggedTradeIds: [...new Set([...(s.loggedTradeIds ?? []), row.tradeId])],
    }));
};

/** For a trade that has closed. It stays in `loggedTradeIds`. */
export const removeOpenTrade = (tradeId: string, sid?: string): void => {
    const session = sessionOrActive(sid);
    if (!session?.openTrades?.[tradeId]) return;
    mutate(session.id, s => {
        const { [tradeId]: _closed, ...openTrades } = s.openTrades ?? {};
        return { ...s, openTrades };
    });
};

/** Finds the chat that suggested a trade, to report back to it. */
export const findSessionByEntryId = (entryId: string): string | undefined => {
    ensureLoaded();
    return state.sessions.find(s => s.entries.some(e => e.id === entryId))?.id;
};

/** Changes the newest plan for this coin, after the trader dragged one of its lines on the chart. False when there is
 *  none, or `update` returns null. */
export const updateLatestSymbolProposal = (
    sid: string, symbol: string, update: (proposal: TradeProposal) => TradeProposal | null,
): boolean => {
    const session = sessionOrActive(sid || undefined);
    const coinOf = (text: string): string => text.trim().toUpperCase();
    const newest = session?.entries.filter(e => e.proposal && coinOf(e.proposal.symbol) === coinOf(symbol)).pop();
    const proposal = newest && update(newest.proposal!);
    if (!session || !proposal) return false;
    mutate(session.id, s => ({ ...s, entries: s.entries.map(e => (e.id === newest.id ? { ...e, proposal } : e)) }));
    return true;
};

/** The trader chose "Arm anyway" for a plan that the review had refused. */
export const overrideAdversary = (planId: string): boolean => {
    ensureLoaded();
    let isFound = false;
    state.sessions = state.sessions.map(session => {
        if (!session.entries.some(e => e.proposal?.planId === planId)) return session;
        isFound = true;
        return {
            ...session,
            entries: session.entries.map(e => (e.proposal?.planId === planId
                ? { ...e, proposal: { ...e.proposal, adversary: { ...e.proposal.adversary!, overridden: true } } }
                : e)),
        };
    });
    if (isFound) commit();
    return isFound;
};
