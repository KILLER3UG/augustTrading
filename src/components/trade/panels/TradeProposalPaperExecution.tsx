/**
 * TradeProposalPaperExecution — the proposal card's paper-execution lane,
 * split out of TradeProposalCard as a pure move: the deterministic order
 * builder, the account-subscription hook, the execute button and the
 * receipt line. Every fill routes through PaperBrokerService/paperCore, which
 * enforce the risk walls, L2 pricing and skillSlug attribution.
 */

import React, { useEffect, useState } from 'react';
import type { TradeProposal } from '../../../services/trade/proposedTrade';
import { getPaperAccount, submitPaperOrder, subscribePaperAccount } from '../../../services/paper/PaperBrokerService';
import type { PaperOrderInput, PaperReceipt } from '../../../services/paper/paperCore';

/** Build a deterministic PaperOrderInput from a TradeProposal + trader risk/leverage. */
export const buildPaperOrderFromProposal = (
    proposal: TradeProposal,
    riskPct: number,
    leverage: number,
): PaperOrderInput => ({
    action: 'open_market',
    symbol: proposal.symbol,
    side: proposal.direction === 'Long' ? 'long' : 'short',
    risk_pct: Number.isFinite(riskPct) && riskPct > 0 ? riskPct : 1,
    leverage: Number.isFinite(leverage) && leverage >= 1 ? Math.floor(leverage) : 1,
    entry_price: proposal.entry,
    stop_loss: proposal.stopLoss,
    take_profits: proposal.takeProfits.slice(0, 3),
    ...(proposal.skillSlug ? { skill_slug: proposal.skillSlug } : {}),
    ...(proposal.rationale ? { thesis: proposal.rationale } : {}),
    notes: {
        strategy: proposal.playbookId?.replace(/[_-]+/g, ' ') ?? proposal.skillSlug?.replace(/[_-]+/g, ' ') ?? 'August plan',
        openedBy: proposal.proposedBy ?? 'August',
        ...(proposal.interval ? { timeframe: proposal.interval } : {}),
        ...(proposal.invalidation ? { cancelIf: proposal.invalidation } : {}),
        ...(proposal.adversary?.objections.length ? { evidence: `Against it: ${proposal.adversary.objections.join(' ')}` } : {}),
    },
});

interface PaperExecutionOptions {
    proposal: TradeProposal;
    planMode: boolean;
    /** The gate's refusal, if any. */
    refused?: string;
    guardBlock: string | null;
    riskPercent: number;
    leverage: number;
    paperEnabled?: boolean;
    onPaperExecute?: (proposal: TradeProposal) => Promise<PaperReceipt>;
}

interface PaperExecution {
    isPaperEnabled: boolean;
    paperBusy: boolean;
    paperReceipt: PaperReceipt | null;
    handlePaperExecute: () => Promise<void>;
}

/** Paper execution state — routes through PaperBrokerService/paperCore
 *  enforcing all risk walls, L2 pricing, and skillSlug attribution. */
export const usePaperExecution = ({
    proposal, planMode, refused, guardBlock, riskPercent, leverage, paperEnabled, onPaperExecute,
}: PaperExecutionOptions): PaperExecution => {
    const [accountPaperEnabled, setAccountPaperEnabled] = useState(true);
    const [paperBusy, setPaperBusy] = useState(false);
    const [paperReceipt, setPaperReceipt] = useState<PaperReceipt | null>(null);
    useEffect(() => {
        if (paperEnabled !== undefined) return;
        let alive = true;
        const unsubscribe = subscribePaperAccount(acc => {
            if (alive) setAccountPaperEnabled(acc.config.enabled);
        });
        void getPaperAccount()
            .then(acc => { if (alive) setAccountPaperEnabled(acc.config.enabled); })
            .catch(() => { /* no stored account yet — default enabled */ });
        return () => { alive = false; unsubscribe(); };
    }, [paperEnabled]);
    const isPaperEnabled = paperEnabled ?? accountPaperEnabled;
    const handlePaperExecute = async (): Promise<void> => {
        if (planMode || !isPaperEnabled || paperBusy || !!refused || !!guardBlock || paperReceipt?.ok) return;
        setPaperBusy(true);
        try {
            const order = buildPaperOrderFromProposal(proposal, riskPercent, leverage);
            const receipt = onPaperExecute
                ? await onPaperExecute(proposal)
                : await submitPaperOrder(order);
            setPaperReceipt(receipt);
        } catch (err) {
            setPaperReceipt({
                ok: false,
                error: 'paper_execute_failed',
                reason: err instanceof Error ? err.message : String(err),
            });
        } finally {
            setPaperBusy(false);
        }
    };
    return { isPaperEnabled, paperBusy, paperReceipt, handlePaperExecute };
};

interface PaperExecuteButtonProps {
    planMode: boolean;
    isPaperEnabled: boolean;
    paperBusy: boolean;
    refused?: string;
    guardBlock: string | null;
    paperReceipt: PaperReceipt | null;
    onExecute: () => Promise<void>;
}

export const PaperExecuteButton: React.FC<PaperExecuteButtonProps> = ({
    planMode, isPaperEnabled, paperBusy, refused, guardBlock, paperReceipt, onExecute,
}) => (
    <button
        type="button"
        onClick={() => { void onExecute(); }}
        disabled={planMode || !isPaperEnabled || paperBusy || !!refused || !!guardBlock || !!paperReceipt?.ok}
        title={planMode
            ? 'Plan Mode is active (read-only). Unlock execution before paper trading.'
            : !isPaperEnabled
                ? 'Paper Mode is off in Settings.'
                : refused
                    ? 'The gate refused this plan.'
                    : guardBlock
                        ? 'The session guard stands down.'
                        : 'Simulate this plan in the local Paper Broker — nothing reaches an exchange'}
        data-testid="proposal-paper-execute"
        className="h-7 rounded-control border border-hairline bg-surface-panel/50 px-2.5 text-ui-dense font-medium text-zinc-200 transition-colors hover:bg-zinc-800 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
    >
        {paperBusy ? 'Simulating…' : paperReceipt?.ok ? 'Simulated' : 'Simulate'}
    </button>
);

export const PaperReceiptLine: React.FC<{ receipt: PaperReceipt }> = ({ receipt }) => (
    <p
        data-testid="proposal-paper-receipt"
        role="status"
        className="mt-1.5 rounded-control border border-hairline bg-surface-page px-2 py-1 font-figure text-ui-2xs text-zinc-300"
    >
        {receipt.ok
            ? `Filled · Paper #${receipt.positionId ?? receipt.orderId ?? 'ok'}${receipt.message ? ` — ${receipt.message}` : ''}`
            : `Refused · ${receipt.reason ?? receipt.error ?? 'Paper order rejected'}`}
    </p>
);
