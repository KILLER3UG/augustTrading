/**
 * TradeProposalAdversary — the isolated adversary reviewer's read of a
 * proposal, split out of TradeProposalCard as a pure move:
 *
 *  - `AdversaryVerdict` is ROW 2's verdict chip (VETO holds the watch,
 *    CAUTION/APPROVE arm it).
 *  - `AdversaryReview` is the detail block: the VETO objections plus the
 *    override that re-arms the watch, and the first CAUTION objection.
 *
 * The reviewer is read-only; only an explicit trader click re-arms a watch a
 * VETO withdrew.
 */

import React from 'react';
import type { TradeProposal } from '../../../services/trade/proposedTrade';
import { toneClass } from '../../../utils/runStatus';

type Adversary = NonNullable<TradeProposal['adversary']>;

/** ROW 2's verdict chip. */
export const AdversaryVerdict: React.FC<{ adversary: Adversary }> = ({ adversary }) => (
    <span
        data-testid="adversary-verdict"
        className={`uppercase tracking-wider ${
            adversary.verdict === 'VETO' && !adversary.overridden
                ? `font-medium ${toneClass('negative')}`
                : adversary.verdict === 'CAUTION'
                    ? 'text-zinc-300'
                    : ''
        }`}
    >
        {adversary.verdict === 'VETO' && !adversary.overridden
            ? 'Adversary VETO · watch held'
            : adversary.verdict === 'UNAVAILABLE'
                ? 'Adversary unavailable'
                : `Adversary: ${adversary.verdict} · watch armed`}
    </span>
);

/** The adversary's objections + the override. A VETO withdrew the
 *  auto-armed watch; only an explicit trader click re-arms it — the
 *  model's own proposal never overrides its own reviewer. */
export const AdversaryReview: React.FC<{ adversary: Adversary }> = ({ adversary }) => (
    <>
        {adversary.verdict === 'VETO' && !adversary.overridden && (
            <div data-testid="adversary-detail" className="rounded-control border border-hairline bg-surface-page p-2">
                <p className={`text-ui-2xs font-medium ${toneClass('negative')}`}>Adversary review — watch withdrawn pending your override</p>
                <ul className="mt-1 space-y-0.5">
                    {adversary.objections.map((o, i) => (
                        <li key={i} className="text-ui-dense leading-4 text-zinc-300">· {o}</li>
                    ))}
                </ul>
                <p className="mt-1 text-ui-2xs text-zinc-500">{adversary.invalidationCheck}</p>
                <button
                    type="button"
                    data-testid="adversary-override"
                    onClick={() => {
                        const plan = adversary.plan;
                        if (!plan) return;
                        void import('../../../services/trade/levelWatchService').then(lw => lw.arm({
                            planId: plan.planId, symbol: plan.symbol, direction: plan.direction,
                            entry: plan.entry, stopLoss: plan.stopLoss, takeProfits: plan.takeProfits,
                            ...(plan.interval ? { interval: plan.interval } : {}),
                        }, null));
                        void import('../../../services/trade/chatStore').then(cs => cs.overrideAdversary(plan.planId));
                    }}
                    className="mt-1.5 inline-flex h-6 items-center rounded-control border border-hairline px-2 text-ui-2xs text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                >
                    Arm the watch anyway
                </button>
            </div>
        )}
        {adversary.verdict === 'CAUTION' && adversary.objections.length > 0 && (
            <p data-testid="adversary-caution" className="text-ui-2xs text-zinc-500">
                Adversary: {adversary.objections[0]}
            </p>
        )}
    </>
);
