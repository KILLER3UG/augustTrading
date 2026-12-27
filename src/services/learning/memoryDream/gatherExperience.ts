/** Collects what happened since the last clean-up: new chats, corrections by the trader, and finished trades. */

import type { SignalRow } from '../../../types/signal';
import type { PaperSettledTrade } from '../../paper/paperCore';
import { getUserProfile } from '../../infrastructure/dbService';
import { getPaperAccount } from '../../paper/PaperBrokerService';
import { finishedPaperTrades } from '../../paper/paperReadout';
import { readSignals } from '../../signals/signalLedger';
import { CORRECTION_CUE_RE } from '../backgroundReview';
import type { LedgerSummaryRow } from './checkAgainstRecord';

export interface DreamExperience {
    newSessions: number;
    /** What the trader wrote when they corrected August. */
    corrections: string[];
    ledger: LedgerSummaryRow[];
    signalRows?: SignalRow[];
    paperTrades?: PaperSettledTrade[];
}

const gatherChats = async (
    username: string,
    sinceMs: number,
): Promise<Pick<DreamExperience, 'newSessions' | 'corrections'>> => {
    let newSessions = 0;
    const corrections: string[] = [];
    try {
        // Loaded when needed, so that memory does not pull in the trade screen's code.
        const { loadSessions } = await import('../../trade/chatSessions');
        const all = loadSessions();
        const sessions = all.filter(s => s.memoryOff !== true);
        newSessions = sessions.filter(s => s.createdAt > sinceMs).length;
        for (const s of sessions) {
            for (const e of s.entries ?? []) {
                if (e.role === 'user' && CORRECTION_CUE_RE.test(e.text)) corrections.push(e.text.slice(0, 200));
            }
        }
        // Chats from the Chat screen are saved on the profile. One that is also a session here must not count twice,
        // and one with memory switched off must not count at all, so `boundIds` includes those sessions too.
        const boundIds = new Set(all.map(s => s.conversationId).filter(Boolean));
        const profile = await getUserProfile(username);
        newSessions += (profile?.conversations ?? [])
            .filter(c => c.timestamp > sinceMs && !boundIds.has(c.id)).length;
    } catch { /* the clean-up still works with less to look at */ }
    return { newSessions, corrections };
};

/** The win rate for each coin and direction. */
const winRates = (signalRows: SignalRow[]): LedgerSummaryRow[] => {
    const byLabel = new Map<string, LedgerSummaryRow>();
    for (const r of signalRows) {
        const status = r.resolution?.status;
        if (status !== 'won' && status !== 'lost') continue;
        const label = `${r.signal.coin} ${r.signal.direction}`.trim();
        const row = byLabel.get(label) ?? { label, wins: 0, losses: 0, sample: 0 };
        if (status === 'won') row.wins += 1; else row.losses += 1;
        row.sample += 1;
        row.winRate = row.wins / row.sample;
        byLabel.set(label, row);
    }
    return [...byLabel.values()];
};

/** Everything since `sinceMs`. Signals and paper trades are not limited by time: the whole record counts. */
export const gatherExperience = async (username: string, sinceMs: number): Promise<DreamExperience> => {
    const chats = await gatherChats(username, sinceMs);
    let ledger: LedgerSummaryRow[] = [];
    let signalRows: SignalRow[] = [];
    let paperTrades: PaperSettledTrade[] = [];
    try {
        signalRows = readSignals(username).filter(r => r.resolution && r.resolution.status !== 'never_triggered');
        ledger = winRates(signalRows);
    } catch { /* the clean-up still works without signals */ }
    try {
        const paper = await getPaperAccount(username);
        paperTrades = Array.isArray(paper?.closedTrades) ? finishedPaperTrades(paper) : [];
    } catch { /* the clean-up still works without paper trades */ }
    return { ...chats, ledger, signalRows, paperTrades };
};
