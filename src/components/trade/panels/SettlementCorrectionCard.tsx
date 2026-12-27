/**
 * The model's proposal to correct one trade in the journal, or to delete it. Nothing changes until the trader confirms. The
 * journal then keeps what the row said before.
 */

import React from 'react';
import type { SettlementCorrectionProposal } from '../../../services/trade/settlementCorrection';
import { TradeOutcome } from '../../../types/enums';

import { Button } from '../../ui/Button';
interface SettlementCorrectionCardProps {
    proposal: SettlementCorrectionProposal;
    /** What the row says now. */
    current?: { outcome?: TradeOutcome; pnlAmount?: number; pnlPercent?: number; entry?: number };
    onConfirm: () => void;
    onDismiss: () => void;
    /** Deletes the row and does not correct it. */
    onVoid?: () => void;
}

const describeOutcome = (outcome?: TradeOutcome): string => outcome ?? 'unsettled';
const fmt = (v?: number): string => (typeof v === 'number' && Number.isFinite(v) ? String(v) : '—');

const fmtPnl = (amount?: number, percent?: number): string => {
    if (typeof amount === 'number' && Number.isFinite(amount)) {
        return `${amount >= 0 ? '+' : ''}${amount}`;
    }
    if (typeof percent === 'number' && Number.isFinite(percent)) {
        return `${percent >= 0 ? '+' : ''}${percent}%`;
    }
    return 'unchanged';
};

export const SettlementCorrectionCard: React.FC<SettlementCorrectionCardProps> = ({
    proposal, current, onConfirm, onDismiss, onVoid,
}) => {
    const outcomeChanges = proposal.outcome !== undefined && proposal.outcome !== current?.outcome;
    const pnlChanges = (proposal.pnlAmount !== undefined && proposal.pnlAmount !== current?.pnlAmount)
        || (proposal.pnlPercent !== undefined && proposal.pnlPercent !== current?.pnlPercent);
    const entryChanges = proposal.correctedEntry !== undefined && proposal.correctedEntry !== current?.entry;

    return (
        <div className="mt-1 rounded-control border border-hairline bg-surface-panel/60 p-2.5"
            data-testid="settlement-correction-card">
            <div className="flex items-center gap-2">
                <span className="rounded-control bg-white/[0.06] px-1.5 py-0.5 text-ui-xs font-bold text-zinc-200">
                    Correction
                </span>
                <span
                    data-testid="simulated-badge"
                    className="rounded-control border border-hairline bg-white/[0.04] px-1.5 py-0.5 font-figure text-ui-2xs text-zinc-300"
                >
                    Simulated
                </span>
                <span className="font-figure text-ui-xs first-letter:uppercase text-zinc-500">
                    proposed settlement fix
                </span>
            </div>

            <p className="mt-2 text-ui-sm text-zinc-300">{proposal.reason}</p>

            <div className="mt-2 grid grid-cols-2 gap-2 rounded-control border border-hairline bg-white/[0.02] p-2 font-figure text-ui-dense tabular-nums">
                <div>
                    <div className="font-figure text-ui-xs text-zinc-500">Outcome</div>
                    <div className={outcomeChanges ? 'font-semibold text-zinc-200' : 'text-zinc-400'}>
                        {outcomeChanges
                            ? `${describeOutcome(current?.outcome)} → ${describeOutcome(proposal.outcome)}`
                            : describeOutcome(current?.outcome)}
                    </div>
                </div>
                <div>
                    <div className="font-figure text-ui-xs text-zinc-500">P&amp;L</div>
                    {proposal.correctedEntry !== undefined && (
                        <div className={entryChanges ? 'font-semibold text-zinc-200' : 'text-zinc-400'}>
                            Entry: {fmt(current?.entry)} → {fmt(proposal.correctedEntry)}
                        </div>
                    )}
                    <div className={pnlChanges ? 'font-semibold text-zinc-200' : 'text-zinc-400'}>
                        {pnlChanges
                            ? `${fmtPnl(current?.pnlAmount, current?.pnlPercent)} → ${fmtPnl(proposal.pnlAmount, proposal.pnlPercent)}`
                            : fmtPnl(current?.pnlAmount, current?.pnlPercent)}
                    </div>
                </div>
            </div>

            <div className="mt-2 flex items-center gap-2">
                <Button variant="primary" type="button" onClick={onConfirm}
                    data-testid="settlement-correction-confirm">
                    Confirm correction
                </Button>
                <Button variant="secondary" type="button" onClick={onDismiss}
                    data-testid="settlement-correction-dismiss">
                    Dismiss
                </Button>
                {onVoid && (
                    <Button variant="secondary" type="button" onClick={onVoid}
                        data-testid="settlement-correction-void">
                        Void row
                    </Button>
                )}
                <span className="ml-auto font-figure text-ui-xs text-zinc-600">
                    nothing changes until you tap
                </span>
            </div>
        </div>
    );
};

export default SettlementCorrectionCard;