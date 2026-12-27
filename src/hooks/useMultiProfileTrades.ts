/**
 * useMultiProfileTrades — aggregates trades and paper records across ALL local
 * profiles (e.g. ace, Gemini, Claude, codex) so the Journal / Trade Log covers
 * every profile, tags each row with `profileUsername`, and supports instant
 * profile filtering without mutating or removing any profile's own data.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LoggedTrade } from '../types/trade';
import type { PaperAccount } from '../services/paper/paperCore';
import { getPaperAccount, submitPaperOrder, subscribePaperAccount } from '../services/paper/PaperBrokerService';
import { getAllUsernames, getUserProfile } from '../services/infrastructure/dbService';
import { buildTradeRecords, type TradeRecord } from '../services/journal/tradeRecords';
import { mergeProfileTrades, openPositionToLoggedTrade } from '../services/journal/multiProfileTradeLog';

export { mergeProfileTrades, openPositionToLoggedTrade };

const BACKGROUND_REFRESH_MS = 15_000;

const tradeTimeMs = (t: LoggedTrade): number => {
    const ms = Date.parse(t.outcomeResolvedAt || t.timestamp || t.decidedAt || '');
    return Number.isFinite(ms) ? ms : 0;
};

export interface MultiProfileTradesState {
    profiles: string[];
    allTrades: LoggedTrade[];
    allRecords: TradeRecord[];
    /** Genuine stored `tradeLog` rows per profile (never cross-profile or synthetic),
     *  safe for profile-scoped Training Archive / corpus sync. */
    rawTradesByProfile: ReadonlyMap<string, readonly LoggedTrade[]>;
    loading: boolean;
    writeRecord: (record: TradeRecord, notes: { strategy?: string; lesson?: string }) => Promise<string | null>;
}

export const useMultiProfileTrades = (
    activeUsername: string,
    activeTrades: readonly LoggedTrade[],
): MultiProfileTradesState => {
    const [otherData, setOtherData] = useState<Array<{ username: string; trades: LoggedTrade[]; account: PaperAccount | null }>>([]);
    const [activeAccountState, setActiveAccountState] = useState<{ owner: string; account: PaperAccount | null } | null>(null);
    const [profiles, setProfiles] = useState<string[]>([activeUsername]);
    const [loading, setLoading] = useState(true);
    const genRef = useRef(0);

    const loadAll = useCallback(async () => {
        const myGen = ++genRef.current;
        try {
            const names = await getAllUsernames().catch(() => [activeUsername]);
            const ordered = [
                activeUsername,
                ...names.filter(u => u.toLowerCase() !== activeUsername.toLowerCase()).sort((a, b) => a.localeCompare(b)),
            ];
            const [actAcct, others] = await Promise.all([
                getPaperAccount(activeUsername).catch(() => null),
                Promise.all(ordered.slice(1).map(async u => {
                    const [prof, acct] = await Promise.all([
                        getUserProfile(u).catch(() => null),
                        getPaperAccount(u).catch(() => null),
                    ]);
                    return { username: u, trades: prof?.tradeLog ?? [], account: acct };
                })),
            ]);
            if (myGen !== genRef.current) return;
            setProfiles(ordered);
            setActiveAccountState({ owner: activeUsername, account: actAcct });
            setOtherData(others);
        } finally {
            if (myGen === genRef.current) setLoading(false);
        }
    }, [activeUsername]);

    useEffect(() => {
        setActiveAccountState(prev => (prev?.owner === activeUsername ? prev : null));
        setLoading(true);
        void loadAll();
        const unsub = subscribePaperAccount(() => { void loadAll(); });
        const timer = typeof setInterval !== 'undefined'
            ? setInterval(() => { void loadAll(); }, BACKGROUND_REFRESH_MS)
            : null;
        return () => {
            genRef.current += 1;
            unsub();
            if (timer !== null) clearInterval(timer);
        };
    }, [activeUsername, loadAll]);

    const activeAccount = activeAccountState?.owner === activeUsername ? activeAccountState.account : null;
    const distinctOthers = useMemo(
        () => otherData.filter(o => o.username.toLowerCase() !== activeUsername.toLowerCase()),
        [otherData, activeUsername],
    );

    const allTrades = useMemo(() => {
        const merged = [
            ...mergeProfileTrades(activeUsername, activeTrades, activeAccount, true),
            ...distinctOthers.flatMap(o => mergeProfileTrades(o.username, o.trades, o.account, false)),
        ];
        return merged.sort((a, b) => tradeTimeMs(b) - tradeTimeMs(a));
    }, [activeUsername, activeTrades, activeAccount, distinctOthers]);

    const allRecords = useMemo(() => {
        const perProfile: TradeRecord[] = [
            ...buildTradeRecords(activeAccount, activeTrades).map(r => ({ ...r, profileUsername: activeUsername })),
            ...distinctOthers.flatMap(o =>
                buildTradeRecords(o.account, o.trades).map(r => ({ ...r, profileUsername: o.username })),
            ),
        ];
        return perProfile
            .sort((a, b) => a.openedAt - b.openedAt)
            .map((r, i) => ({ ...r, number: i + 1 }))
            .reverse();
    }, [activeUsername, activeAccount, activeTrades, distinctOthers]);

    const rawTradesByProfile = useMemo(() => {
        const map = new Map<string, readonly LoggedTrade[]>();
        map.set(activeUsername, activeTrades);
        for (const o of distinctOthers) map.set(o.username, o.trades);
        return map;
    }, [activeUsername, activeTrades, distinctOthers]);

    const writeRecord = useCallback(async (
        record: TradeRecord,
        notes: { strategy?: string; lesson?: string },
    ): Promise<string | null> => {
        const owner = record.profileUsername || activeUsername;
        const receipt = await submitPaperOrder({ action: 'annotate', position_id: record.id, notes }, { username: owner });
        if (receipt.ok) void loadAll();
        return receipt.ok ? null : receipt.reason ?? 'It was not saved. Try again.';
    }, [activeUsername, loadAll]);

    return { profiles, allTrades, allRecords, rawTradesByProfile, loading, writeRecord };
};
