/**
 * usePaperBook — the one live view of the paper account for the UI: the
 * account, a live price per held coin, and the close action. The positions
 * panel and the utility rail both read it, so they cannot disagree.
 *
 * The desk streams prices only for the coin on screen; every other held coin is
 * asked for every few seconds, and only while `live` is true.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { getPaperAccount, submitPaperOrder, subscribePaperAccount } from '../services/paper/PaperBrokerService';
import type { PaperAccount } from '../services/paper/paperCore';
import { hasPaperStream, paperMark, pollPaperMark } from '../services/paper/paperMarks';
import { subscribePaperLiveTicks } from '../services/trade/futuresStreams';
import { getActiveUsername } from '../utils/activeUser';
import { display } from '../utils/symbol';

const POLL_MS = 8_000;

export interface PaperBook {
    account: PaperAccount | null;
    /** Live price by coin; a coin with none is absent, never guessed. */
    marks: Record<string, number>;
    closingId: string | null;
    note: string | null;
    close: (positionId: string, symbol: string) => Promise<void>;
}

export const usePaperBook = (username?: string | null, live: boolean = true): PaperBook => {
    const user = username ?? getActiveUsername() ?? 'default';
    const [account, setAccount] = useState<PaperAccount | null>(null);
    const [, setTick] = useState(0);
    const [closingId, setClosingId] = useState<string | null>(null);
    const [note, setNote] = useState<string | null>(null);

    useEffect(() => {
        let alive = true;
        setAccount(null); // another profile's trades are not these
        setNote(null);
        const unsubscribe = subscribePaperAccount(next => { if (alive) setAccount(next); });
        void getPaperAccount(user)
            .then(next => { if (alive) setAccount(next); })
            .catch(() => { /* no readable paper account yet: the empty state */ });
        return () => { alive = false; unsubscribe(); };
    }, [user]);

    const heldKey = useMemo(
        () => [...new Set((account?.positions ?? []).map(p => p.symbol))].sort().join(','),
        [account],
    );

    useEffect(() => {
        if (!live || !heldKey) return;
        const held = new Set(heldKey.split(','));
        return subscribePaperLiveTicks(symbol => { if (held.has(symbol)) setTick(t => t + 1); });
    }, [live, heldKey]);

    useEffect(() => {
        if (!live || !heldKey) return;
        let alive = true;
        const poll = (): void => {
            for (const symbol of heldKey.split(',')) {
                if (hasPaperStream(symbol)) continue;
                // Re-render either way, so a price that got old can disappear.
                void pollPaperMark(symbol).then(() => { if (alive) setTick(t => t + 1); });
            }
        };
        poll();
        const timer = setInterval(poll, POLL_MS);
        return () => { alive = false; clearInterval(timer); };
    }, [live, heldKey]);

    const marks: Record<string, number> = {};
    for (const symbol of heldKey ? heldKey.split(',') : []) {
        const price = paperMark(symbol);
        if (price !== null) marks[symbol] = price;
    }

    const close = useCallback(async (positionId: string, symbol: string): Promise<void> => {
        if (closingId) return;
        setClosingId(positionId);
        setNote(null);
        try {
            const receipt = await submitPaperOrder({ action: 'close', symbol, position_id: positionId }, { username: user });
            setNote(receipt.ok
                ? `Closed ${display(symbol)}${receipt.message ? ` — ${receipt.message}` : ''}`
                : `Close refused — ${receipt.reason ?? receipt.error ?? 'error'}`);
        } catch (err) {
            setNote(err instanceof Error ? err.message : String(err));
        } finally {
            setClosingId(null);
        }
    }, [closingId, user]);

    return { account, marks, closingId, note, close };
};
