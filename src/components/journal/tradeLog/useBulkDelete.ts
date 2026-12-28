import { useEffect, useMemo, useState } from 'react';
import { addChatSystemEntry } from '../../../services/trade/chatStore';
import type { LoggedTrade } from '../../../types';
import { askDesk } from '../../../utils/askDesk';

const UNDO_MS = 60_000;

/** Deleted trades that can still be brought back. `deadline` is a clock time, so a tab in the background can't stretch it. */
interface UndoBuffer {
    rows: LoggedTrade[];
    reason: string;
    deadline: number;
}

interface BulkDeleteInput {
    trades: LoggedTrade[];
    selectedIds: string[];
    clearSelection: () => void;
    username?: string;
    onDeleteTrades: (ids: string[]) => void;
    /** Puts deleted trades back. Without it, only the notes are written. */
    onRestoreTrades?: (trades: LoggedTrade[]) => void;
}

/** Remembers the last 50 deletions of this profile: when, which trades and why. */
const writeAuditRecord = (username: string | undefined, rows: LoggedTrade[], reason: string): void => {
    const auditKey = `august_bulk_delete_audit_v1_${username || 'default'}`;
    try {
        const raw = localStorage.getItem(auditKey);
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        const prev = Array.isArray(parsed) ? parsed : [];
        const next = [...prev, { at: new Date().toISOString(), count: rows.length, ids: rows.map(t => t.id), reason }].slice(-50);
        localStorage.setItem(auditKey, JSON.stringify(next));
    } catch (err) {
        console.warn('[JOURNAL BULK DELETE] audit trail write failed:', err);
    }
};

/** Deletes the selected trades in two steps, with 60 seconds to undo it. */
export const useBulkDelete = ({ trades, selectedIds, clearSelection, username, onDeleteTrades, onRestoreTrades }: BulkDeleteInput) => {
    const [isOpen, setIsOpen] = useState(false);
    const [isArmed, setIsArmed] = useState(false);
    const [reason, setReason] = useState('');
    const [undoBuffer, setUndoBuffer] = useState<UndoBuffer | null>(null);
    const [secondsLeft, setSecondsLeft] = useState(0);
    const [undoNote, setUndoNote] = useState<string | null>(null);

    // From the clock at every step, and gone when the time is over.
    useEffect(() => {
        if (!undoBuffer) {
            setSecondsLeft(0);
            return;
        }
        const tick = () => {
            const remaining = Math.max(0, Math.ceil((undoBuffer.deadline - Date.now()) / 1000));
            setSecondsLeft(remaining);
            if (remaining <= 0) setUndoBuffer(null);
        };
        tick();
        const timer = window.setInterval(tick, 1000);
        return () => window.clearInterval(timer);
    }, [undoBuffer]);

    /** The selected trades as they are now, without those that are gone. */
    const selectedTrades = useMemo(() => trades.filter(t => selectedIds.includes(t.id)), [trades, selectedIds]);

    const open = (): void => {
        if (selectedIds.length === 0) return;
        setUndoNote(null);
        setReason('');
        setIsArmed(false);
        setIsOpen(true);
    };

    const close = (): void => {
        setIsOpen(false);
        setIsArmed(false);
        setReason('');
    };

    // First note what is deleted, then delete. The line in the chat stays even if the browser's storage is cleared.
    const confirmDelete = (): void => {
        const rows = selectedTrades;
        if (rows.length === 0) return;
        const why = reason.trim();
        setUndoBuffer({ rows, reason: why, deadline: Date.now() + UNDO_MS });
        writeAuditRecord(username, rows, why);
        onDeleteTrades(rows.map(t => t.id));
        clearSelection();
        close();
        addChatSystemEntry(`[JOURNAL BULK DELETE] Removed ${rows.length} trade(s) (${rows.map(r => r.analysis?.coinName || r.id).slice(0, 4).join(', ')}): ${why || 'no reason stated'}.`);
    };

    const undo = (): void => {
        if (!undoBuffer) return;
        const restoredCount = undoBuffer.rows.length;
        if (onRestoreTrades) {
            onRestoreTrades(undoBuffer.rows);
            setUndoNote(null);
            // Only say "restored" if it really happened.
            addChatSystemEntry(`[JOURNAL BULK DELETE UNDONE] Restored ${restoredCount} trade(s).`);
        } else {
            // They can't be brought back here, and the text says so.
            const note = 'Restore bridge is not connected in this surface yet — the void is recorded in the audit trail and chat transcript.';
            setUndoNote(note);
            console.warn(`[JOURNAL BULK DELETE UNDONE] ${note}`);
        }
        setUndoBuffer(null);
    };

    // The desk shows the card to correct or delete. It gets the first selected trade, or all ids.
    const askDeskInstead = (): void => {
        const first = selectedTrades[0];
        if (first) {
            askDesk('correct', { tradeId: first.id, symbol: first.analysis?.coinName, at: first.timestamp });
        } else {
            askDesk('correct', { tradeIds: selectedIds, intent: 'void-or-correct' });
        }
        close();
    };

    return {
        isOpen,
        open,
        close,
        isArmed,
        arm: () => setIsArmed(true),
        reason,
        setReason,
        selectedTrades,
        confirmDelete,
        askDeskInstead,
        undoBuffer,
        secondsLeft,
        undo,
        undoNote,
        dismissUndoNote: () => setUndoNote(null),
    };
};

export type BulkDelete = ReturnType<typeof useBulkDelete>;
