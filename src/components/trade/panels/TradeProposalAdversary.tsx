/**
 * A second model's opinion on a plan. A veto stops the watch on the plan's levels, and only the trader can start it again.
 */

import React from 'react';
import type { TradeProposal } from '../../../services/trade/proposedTrade';
import { toneClass } from '../../../utils/runStatus';
import { arm } from '../../../services/trade/levelWatchService';
import { overrideAdversary } from '../../../services/trade/chatStore';

type Adversary = NonNullable<TradeProposal['adversary']>;

export const AdversaryVerdict: React.FC<{ adversary: Adversary }> = ({ adversary }) => (
    <span
        data-testid="adversary-verdict"
        className={`first-letter:uppercase ${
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
                        arm({
                            planId: plan.planId, symbol: plan.symbol, direction: plan.direction,
                            entry: plan.entry, stopLoss: plan.stopLoss, takeProfits: plan.takeProfits,
                            ...(plan.interval ? { interval: plan.interval } : {}),
                        }, null);
                        overrideAdversary(plan.planId);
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
