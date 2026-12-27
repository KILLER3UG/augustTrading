/**
 * The model's proposal to change a risk limit. A stricter limit takes one tap. A looser one takes two, because that is the
 * direction that can hurt. Nothing changes until the trader confirms, and they can revert it for a short time after.
 */

import React, { useState } from 'react';
import type { RiskChangeProposal } from '../../../services/trade/riskChangeProposal';
import { riskTargetLabel } from '../../../services/trade/riskChangeProposal';

import { Button } from '../../ui/Button';
/** The proposals that got their first tap. It is kept outside the card, because scrolling away unmounts the card and would
 *  lose the tap. */
const MAX_ARMED = 200;
const armedLoosen = new Set<string>();

export const isLoosenArmed = (id: string): boolean => armedLoosen.has(id);

export const armLoosen = (id: string): void => {
    if (armedLoosen.size >= MAX_ARMED) {
        const oldest = armedLoosen.values().next();
        if (!oldest.done) armedLoosen.delete(oldest.value);
    }
    armedLoosen.add(id);
};

export interface RiskChangeCardProps {
    proposal: RiskChangeProposal;
    /** Confirmed, and can still be reverted. */
    applied?: boolean;
    revert?: { previousValue: number | string; msLeft: number };
    onConfirm?: () => void;
    onDismiss?: () => void;
    onRevert?: () => void;
}

/** The risk rules are a text, which may be empty. */
const fmtValue = (v: number | string): string => (v === '' ? '(empty)' : String(v));
const VALUE_WRAP = 'whitespace-pre-wrap break-words';

export const RiskChangeCard: React.FC<RiskChangeCardProps> = ({
    proposal, applied = false, revert, onConfirm, onDismiss, onRevert,
}) => {
    const tighten = proposal.direction === 'tighten';
    const [loosenArmed, setLoosenArmed] = useState(() => isLoosenArmed(proposal.id));
    const secondsLeft = revert ? Math.max(1, Math.ceil(revert.msLeft / 1000)) : 0;

    if (applied) {
        return (
            <div className="mt-1 rounded-control border border-hairline bg-surface-panel/60 p-2.5"
                data-testid="risk-change-applied">
                <div className="flex items-center gap-2">
                    <span className="rounded-control bg-white/[0.06] px-1.5 py-0.5 text-ui-xs font-bold text-zinc-200">
                        Risk change applied
                    </span>
                    <span className="font-figure text-ui-xs first-letter:uppercase text-zinc-500">
                        {riskTargetLabel(proposal.target)}
                    </span>
                </div>
                <p className={`mt-2 font-figure text-ui-dense tabular-nums text-zinc-300 ${VALUE_WRAP}`}>
                    {fmtValue(proposal.currentValue)} → <span className="font-semibold text-zinc-200">{fmtValue(proposal.proposedValue)}</span>
                </p>
                {onRevert && revert && (
                    <div className="mt-2 flex items-center gap-2">
                        <button type="button" onClick={onRevert}
                            className="rounded-control border border-hairline px-2 py-1 text-ui-dense text-zinc-300 transition-colors hover:bg-white/[0.06]"
                            data-testid="risk-change-revert">
                            {proposal.target === 'riskConstitution' ? 'Put the old text back' : `Revert to ${fmtValue(revert.previousValue)}`}
                        </button>
                        <span className="font-figure text-ui-2xs text-zinc-600">window {secondsLeft}s</span>
                    </div>
                )}
            </div>
        );
    }

    return (
        <div className="mt-1 rounded-control border border-hairline bg-surface-panel/60 p-2.5"
            data-testid="risk-change-card">
            <div className="flex items-center gap-2">
                <span className="rounded-control bg-white/[0.06] px-1.5 py-0.5 text-ui-xs font-bold text-zinc-200">
                    Risk change
                </span>
                <span className="rounded-control px-1.5 py-0.5 font-figure text-ui-2xs first-letter:uppercase text-zinc-300">
                    {tighten ? 'tightens' : 'loosens'}
                </span>
                <span className="ml-auto font-figure text-ui-xs first-letter:uppercase text-zinc-500">
                    {riskTargetLabel(proposal.target)}
                </span>
            </div>

            <p className="mt-2 text-ui-sm text-zinc-300">{proposal.reason}</p>

            <div className="mt-2 grid grid-cols-2 gap-2 rounded-control border border-hairline bg-white/[0.02] p-2 font-figure text-ui-dense tabular-nums">
                <div>
                    <div className="font-figure text-ui-xs text-zinc-500">Now</div>
                    <div className={`text-zinc-400 ${VALUE_WRAP}`}>{fmtValue(proposal.currentValue)}</div>
                </div>
                <div>
                    <div className="font-figure text-ui-xs text-zinc-500">Proposed</div>
                    <div className={`font-semibold text-zinc-200 ${VALUE_WRAP}`}>{fmtValue(proposal.proposedValue)}</div>
                </div>
            </div>

            <div className="mt-2 flex items-center gap-2">
                {tighten || loosenArmed ? (
                    <Button variant="primary" type="button" onClick={onConfirm}
                        data-testid="risk-change-confirm">
                        {tighten ? 'Confirm change' : 'Confirm: apply the looser limit'}
                    </Button>
                ) : (
                    <Button variant="secondary" type="button" onClick={() => { armLoosen(proposal.id); setLoosenArmed(true); }}
                        className="font-semibold"
                        data-testid="risk-change-arm">
                        Loosens risk — confirm?
                    </Button>
                )}
                <Button variant="secondary" type="button" onClick={onDismiss}
                    data-testid="risk-change-dismiss">
                    Dismiss
                </Button>
                <span className="ml-auto font-figure text-ui-xs text-zinc-600">
                    {tighten ? 'one tap tightens' : 'loosening needs the second tap'}
                </span>
            </div>
        </div>
    );
};

export default RiskChangeCard;
