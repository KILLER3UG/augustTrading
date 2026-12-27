import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { messageFromJournalRow, type SettlementFeedback } from '../services/tracking/journalRow';
import { registerJournalOutcomeBridge } from '../services/tracking/journalOutcomeBridge';
import { syncClosedTradeToNotebook } from '../services/tracking/settlementLearning';
import { TradeOutcome, type LoggedTrade, type Message } from '../types';
import { getActiveUsername } from '../utils/activeUser';

type Answer = { ok: boolean; error?: string };

const ROW_GONE: Answer = { ok: false, error: 'the journal row is no longer present' };

/** Runs one write, and turns an error into an answer the tracker can try again on. */
const attempt = async (write: () => Promise<unknown>): Promise<Answer> => {
    try {
        await write();
        return { ok: true };
    } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
};

interface UseJournalBridgeParams {
    rowsRef: MutableRefObject<LoggedTrade[]>;
    setRows: Dispatch<SetStateAction<LoggedTrade[]>>;
    messagesRef: { current: Message[] };
    settle: (message: Message, outcome: TradeOutcome.WIN | TradeOutcome.LOSS, feedback: SettlementFeedback) => Promise<void>;
}

/** Lets the position tracker, which runs outside React, read journal rows and write results to them. */
export const useJournalBridge = ({ rowsRef, setRows, messagesRef, settle }: UseJournalBridgeParams): void => {
    const settleRef = useRef(settle);
    useEffect(() => { settleRef.current = settle; }, [settle]);

    useEffect(() => {
        const rowOf = (tradeId: string): LoggedTrade | undefined => rowsRef.current.find(t => t.id === tradeId);
        return registerJournalOutcomeBridge({
            read: tradeId => {
                const row = rowOf(tradeId);
                if (!row) return null;
                return {
                    outcome: row.outcome as 'PENDING' | 'WIN' | 'LOSS' | 'ENTRY_NOT_HIT' | 'SKIPPED',
                    ...(row.outcomeResolvedAt ? { resolvedAt: row.outcomeResolvedAt } : {}),
                };
            },
            readTrade: tradeId => rowOf(tradeId) ?? null,
            settle: async (tradeId, settlement) => {
                const row = rowOf(tradeId);
                if (!row) return ROW_GONE;
                if (row.outcome !== TradeOutcome.PENDING) return { ok: true };
                if (!row.analysis) return { ok: false, error: 'the journal row has no analysis' };
                const message = messagesRef.current.find(m => m.id === tradeId) ?? messageFromJournalRow(row);
                const reversed = settlement.resolutionRecord?.slHitThenReversedToTp;
                return attempt(() => settleRef.current(message, settlement.outcome === 'WIN' ? TradeOutcome.WIN : TradeOutcome.LOSS, {
                    outcomeResolvedAt: settlement.resolvedAt,
                    ...(settlement.realizedR !== undefined ? { realizedR: settlement.realizedR } : {}),
                    ...(settlement.excursions ? { excursions: settlement.excursions } : {}),
                    ...(reversed !== undefined ? { slHitThenReversedToTp: reversed } : {}),
                    resolutionSource: 'tracker',
                }));
            },
            applyDiagnosis: async (tradeId, diagnosis, postMortem) => {
                const row = rowOf(tradeId);
                if (!row) return ROW_GONE;
                // The trader wrote this note, so it stays.
                if ((row.postMortem ?? '').trim().length > 0 && !row.postMortemModel) return { ok: true, preserved: true };
                const next: LoggedTrade = {
                    ...row,
                    postMortem,
                    postMortemCreatedAt: diagnosis.createdAt,
                    ...(diagnosis.model ? { postMortemModel: diagnosis.model } : {}),
                };
                rowsRef.current = rowsRef.current.map(t => t.id === tradeId ? next : t);
                setRows(prev => prev.map(t => t.id === tradeId ? next : t));
                return attempt(() => syncClosedTradeToNotebook(next, rowsRef.current, getActiveUsername()));
            },
            recordSettlement: async tradeId => {
                const row = rowOf(tradeId);
                return row ? attempt(() => syncClosedTradeToNotebook(row, rowsRef.current, getActiveUsername())) : ROW_GONE;
            },
        });
    }, []);
};
