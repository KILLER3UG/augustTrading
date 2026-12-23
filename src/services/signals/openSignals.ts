/**
 * openSignals — the calls that are still open, as the `signal_list` desk tool
 * returns them.
 *
 * `august signals` and the `august_signals` MCP tool ask for this next to the
 * graded track record, so an agent sees the calls August already recorded
 * before it adds one. Pure: the executor passes the ledger rows in.
 */
import type { SignalRow } from '../../types/signal';
import { fitRows } from '../../utils/fitRows';
import { askedCoin, baseOf } from '../../utils/symbol';
import { harnessOf } from './signalService';

const THESIS_CHARS = 200;

const NOTE = 'Open means August has not graded the call yet, and it grades every 15 minutes or so while it runs: the entry, stop or target '
    + 'may already have been hit, so check the price. pastExpiry means the call has run out: do not treat it as live. '
    + 'These are calls August recorded, not exchange positions, which August cannot see.';

export const openSignalsReport = (
    rows: readonly SignalRow[],
    filter: { harness?: string; coin?: string } = {},
    now: number = Date.now(),
): { open: number; signals: Record<string, unknown>[]; olderNotListed?: number; note: string } => {
    // Any spelling of the coin finds it: a false "none open" is the costly answer.
    const coin = filter.coin ? askedCoin(filter.coin) : '';
    const open = rows
        .filter(r => r.status === 'open' && (!coin || baseOf(r.signal.coin) === coin) && (!filter.harness || harnessOf(r) === filter.harness))
        .sort((a, b) => b.signal.emittedAt - a.signal.emittedAt);
    const { rows: signals, notListed: olderNotListed } = fitRows(open.map((row): Record<string, unknown> => {
        const s = row.signal;
        return {
            id: s.id, coin: s.coin, direction: s.direction, entry: s.entry, stop: s.stop, target: s.target,
            ...(s.trigger ? { trigger: s.trigger } : {}),
            ...(s.conviction !== undefined ? { conviction: s.conviction } : {}),
            thesis: s.thesis.length > THESIS_CHARS ? `${s.thesis.slice(0, THESIS_CHARS - 1)}…` : s.thesis,
            harness: harnessOf(row),
            emittedAt: new Date(s.emittedAt).toISOString(),
            expiresAt: new Date(s.expiresAt).toISOString(),
            pastExpiry: now > s.expiresAt,
        };
    }));
    return {
        open: open.length,
        signals,
        ...(olderNotListed > 0 ? { olderNotListed } : {}),
        note: olderNotListed > 0 ? `${NOTE} The oldest ${olderNotListed} are not listed: ask again with a coin.` : NOTE,
    };
};
