import React, { useEffect, useRef, useState } from 'react';
import { undoWindowOf } from '../../../services/trade/tradeDecision';
import { toneClass } from '../../../utils/runStatus';
import { CheckCircle } from '../../shared/Icons';

/** The approval that can still be taken back, checked each second. It is stored outside the card, which can be
 *  unmounted while it scrolls away. */
export const useUndoWindow = (entryId: string | undefined, onClosed?: () => void): ReturnType<typeof undoWindowOf> => {
    const undo = entryId ? undoWindowOf(entryId) : undefined;
    const [, setClock] = useState(0);
    useEffect(() => {
        if (!undo) return;
        const t = setInterval(() => {
            setClock(c => c + 1);
            // The host must swap this card for the "tracked" row, or its approve button would come back.
            if (entryId && !undoWindowOf(entryId)) onClosed?.();
        }, 1000);
        return () => clearInterval(t);
    }, [!!undo, undo?.rowId]);
    return undo;
};

export const ApprovedRow: React.FC<{ undo: NonNullable<ReturnType<typeof undoWindowOf>>; onUndo?: () => void }> = ({ undo, onUndo }) => (
    <div className="mt-2.5 flex items-center gap-2 rounded-control border border-hairline bg-surface-page p-2" data-testid="proposal-undo-window">
        <CheckCircle className="h-3.5 w-3.5 shrink-0 text-zinc-300" aria-hidden="true" />
        <span className="text-ui-dense text-zinc-200">
            Approved{undo.planId ? ` — plan ${undo.planId} is logged and monitored` : ' — logged and monitored'}.
        </span>
        {onUndo && (
            <button type="button" onClick={onUndo}
                className="ml-auto h-7 shrink-0 rounded-control border border-line bg-zinc-800 px-2.5 text-ui-dense text-zinc-200 transition-colors hover:bg-surface-page"
                data-testid="proposal-undo">
                Undo ({Math.max(1, Math.ceil(undo.msLeft / 1000))}s)
            </button>
        )}
    </div>
);

/** Asks why the trader skips the plan. The reason is optional. */
export const DeclineForm: React.FC<{ open: boolean; onClose: () => void; onReject: (reason?: string) => void }> = ({ open, onClose, onReject }) => {
    const [reason, setReason] = useState('');
    const inputRef = useRef<HTMLInputElement | null>(null);
    useEffect(() => {
        if (open) inputRef.current?.focus();
    }, [open]);
    const confirm = (): void => {
        onReject(reason.trim() || undefined);
        onClose();
    };
    return (
        <div
            className={`motion-collapse-grid ${open ? 'pointer-events-auto' : 'pointer-events-none'}`}
            data-open={open ? 'true' : 'false'}
            aria-hidden={!open}
        >
            <div>
                <div className="mb-2 flex items-center gap-1.5">
                    <input
                        ref={inputRef}
                        type="text"
                        tabIndex={open ? 0 : -1}
                        value={reason}
                        onChange={e => setReason(e.target.value)}
                        onKeyDown={e => {
                            if (e.key === 'Enter') {
                                e.preventDefault();
                                confirm();
                            } else if (e.key === 'Escape') {
                                e.preventDefault();
                                onClose();
                            }
                        }}
                        placeholder="Optional: why skip? (kept in your hold ledger)"
                        maxLength={300}
                        className="h-7 min-w-0 flex-1 rounded-control border border-hairline bg-surface-page px-2 text-ui-dense text-zinc-200 placeholder:text-zinc-600 focus:border-zinc-500 focus:outline-none"
                        data-testid="proposal-decline-reason"
                    />
                    <button
                        type="button"
                        tabIndex={open ? 0 : -1}
                        onClick={confirm}
                        data-testid="proposal-confirm-reject"
                        className={`h-7 shrink-0 rounded-control border ${toneClass('negative', 'border')} ${toneClass('negative', 'surface')} px-2.5 text-ui-dense font-medium ${toneClass('negative', 'softText')} transition-colors hover:bg-zinc-800 active:scale-[0.98]`}
                    >
                        Confirm skip
                    </button>
                    <button
                        type="button"
                        tabIndex={open ? 0 : -1}
                        onClick={onClose}
                        className="h-7 shrink-0 rounded-control border border-hairline bg-surface-panel/50 px-2 text-ui-dense text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                    >
                        Cancel
                    </button>
                </div>
            </div>
        </div>
    );
};

interface ApproveButtonProps {
    planMode: boolean;
    refused?: string | null;
    guardBlock: string | null;
    awaitingLog: boolean;
    /** The price has moved or the plan is old, so the first tap only asks again. */
    needsStaleConfirm: boolean;
    onAcknowledgeStale: () => void;
    onApprove: () => void;
}

const approveLabel = ({ planMode, refused, guardBlock, awaitingLog, needsStaleConfirm }: ApproveButtonProps): string => {
    if (planMode) return 'Locked (Plan Mode)';
    if (refused) return 'Refused by the gate';
    if (guardBlock) return 'Guard stands down';
    if (awaitingLog) return 'Checking the gate…';
    return needsStaleConfirm ? 'Re-confirm: track anyway' : 'Track plan';
};

const disabledReason = ({ planMode, refused, guardBlock }: ApproveButtonProps): string | undefined => {
    if (planMode) return 'Plan Mode is active (read-only). Click "Unlock execution" to track this plan.';
    if (refused) return 'The gate refused this plan; the reason is printed above.';
    return guardBlock ? 'The session guard stands down; the reason is printed above.' : undefined;
};

export const ApproveButton: React.FC<ApproveButtonProps> = props => {
    const { planMode, refused, guardBlock, awaitingLog, needsStaleConfirm, onAcknowledgeStale, onApprove } = props;
    return (
        <button
            type="button"
            onClick={() => {
                if (planMode) return;
                if (needsStaleConfirm) onAcknowledgeStale();
                else onApprove();
            }}
            disabled={planMode || awaitingLog || !!refused || !!guardBlock}
            title={disabledReason(props)}
            data-testid="proposal-approve"
            className="h-7 rounded-control bg-zinc-100 px-3 text-ui-dense font-medium text-zinc-950 transition-colors hover:bg-white active:scale-[0.98] disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-400"
        >
            {approveLabel(props)}
        </button>
    );
};
