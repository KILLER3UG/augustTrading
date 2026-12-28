import { useMemo, useRef, useState } from 'react';
import { useMultiProfileTrades } from '../../../hooks/useMultiProfileTrades';
import type { LoggedTrade } from '../../../types';

interface ShownProfileOptions {
    /** The active trader. */
    username?: string;
    /** The trades of the active trader. */
    trades: LoggedTrade[];
    onDeleteTrades: (ids: string[]) => void;
    onRestoreTrades?: (trades: LoggedTrade[]) => void;
    onUpdateInsights: (ids: string[]) => void;
}

const countByProfile = (profiles: readonly string[], rows: ReadonlyArray<{ profileUsername?: string }>, activeUsername: string): Map<string, number> => {
    const counts = new Map(profiles.map(profile => [profile, 0]));
    for (const row of rows) {
        const profile = row.profileUsername || activeUsername;
        counts.set(profile, (counts.get(profile) ?? 0) + 1);
    }
    return counts;
};

/**
 * The trades and records of all profiles, or of the one the trader selected. Everyone's trades can be read here, but
 * only those of the active trader can be deleted, restored or summarized.
 */
export function useShownProfile({ username, trades, onDeleteTrades, onRestoreTrades, onUpdateInsights }: ShownProfileOptions) {
    const [filter, setFilter] = useState('all');
    const activeUsername = username
        || (typeof localStorage !== 'undefined' ? (localStorage.getItem('last_active_user') || 'default') : 'default');
    const { profiles, allTrades, allRecords, rawTradesByProfile, loading, writeRecord } = useMultiProfileTrades(activeUsername, trades);
    // A selected profile can be deleted meanwhile.
    const selected = profiles.includes(filter) ? filter : 'all';
    // Reports and the training archive belong to one profile, so "all" means the active trader there.
    const shownUsername = selected === 'all' ? activeUsername : selected;

    const shownTrades = useMemo(
        () => (selected === 'all' ? allTrades : allTrades.filter(t => t.profileUsername === selected)),
        [allTrades, selected],
    );
    const shownRecords = useMemo(
        () => (selected === 'all'
            ? allRecords
            : allRecords.filter(r => r.profileUsername === selected).map((r, i, own) => ({ ...r, number: own.length - i }))),
        [allRecords, selected],
    );
    const storedTrades = useMemo(
        () => rawTradesByProfile.get(shownUsername) ?? (shownUsername === activeUsername ? trades : []),
        [rawTradesByProfile, shownUsername, activeUsername, trades],
    );
    const tradeCounts = useMemo(() => countByProfile(profiles, allTrades, activeUsername), [profiles, allTrades, activeUsername]);
    const recordCounts = useMemo(() => countByProfile(profiles, allRecords, activeUsername), [profiles, allRecords, activeUsername]);

    const ownIds = useMemo(() => new Set(trades.map(t => t.id)), [trades]);
    const lastDeletedIds = useRef<Set<string>>(new Set());
    const deleteOwn = useMemo(() => (ids: string[]): void => {
        const own = ids.filter(id => ownIds.has(id));
        lastDeletedIds.current = new Set(own);
        if (own.length > 0) onDeleteTrades(own);
    }, [ownIds, onDeleteTrades]);
    const restoreOwn = useMemo(() => onRestoreTrades && ((rows: LoggedTrade[]): void => {
        const own = rows.filter(r => lastDeletedIds.current.has(r.id) && r.profileUsername === activeUsername);
        if (own.length > 0) onRestoreTrades(own);
    }), [onRestoreTrades, activeUsername]);
    const updateOwnInsights = useMemo(() => (ids: string[]): void => {
        const own = ids.filter(id => ownIds.has(id));
        if (own.length > 0) onUpdateInsights(own);
    }, [ownIds, onUpdateInsights]);

    return {
        activeUsername, profiles, allTrades, allRecords, loading, writeRecord,
        selected, select: setFilter,
        username: shownUsername,
        trades: shownTrades,
        records: shownRecords,
        /** As stored in that one profile, without rows made up from open positions. */
        storedTrades,
        tradeCounts, recordCounts,
        deleteOwn, restoreOwn, updateOwnInsights,
    };
}
