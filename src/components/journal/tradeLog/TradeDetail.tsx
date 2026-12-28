import React from 'react';
import { formatPaperFillAssumptions, isSimulatedTrade, PAPER_EXECUTION_SCOPE } from '../../../services/tracking/paperExecution';
import type { LoggedTrade } from '../../../types';
import { countedOutcome } from '../../../utils/countedResult';
import { phtDayYear } from '../../../utils/timezone';
import { ChevronLeftIcon } from '../../shared/Icons';
import { SurfaceTitle } from '../../ui/SurfaceTitle';
import { PaperTradeBreakdown } from '../PaperTradeBreakdown';
import TrackedPostMortem from '../TrackedPostMortem';
import { TradeLessons } from '../TradeLessons';
import { OutcomeBadge } from '../TradeLogRow';
import { TradeSetup } from './TradeSetup';

interface TradeDetailProps {
    trade: LoggedTrade;
    onBack: () => void;
    modelIdToName: Record<string, string>;
    username?: string;
}

/** One trade on the full page, with a button back to the list. */
export const TradeDetail: React.FC<TradeDetailProps> = ({ trade, onBack, modelIdToName, username }) => {
    const { analysis, timestamp, postMortem, postMortemCreatedAt, postMortemModel } = trade;
    return (
        <div className="flex flex-col h-full bg-surface-page">
            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
                <div className="px-8 pt-2 pb-16 w-full max-w-4xl mx-auto">
                    <button
                        onClick={onBack}
                        className="flex items-center gap-1.5 text-ui-base text-zinc-400 hover:text-zinc-100 transition-colors mb-8"
                        aria-label="Back to trade list"
                    >
                        <ChevronLeftIcon className="w-4 h-4" aria-hidden="true" /> Back
                    </button>

                    <SurfaceTitle>{analysis.coinName}</SurfaceTitle>
                    <p className="text-ui-base text-zinc-500 mt-2 mb-8">
                        {analysis.direction || 'Neutral'}
                        {' · '}
                        {phtDayYear(timestamp)}
                    </p>

                    <div className="mb-4 flex flex-wrap items-center gap-2">
                        <OutcomeBadge outcome={countedOutcome(trade)} />
                        {isSimulatedTrade(trade) && (
                            <span
                                data-testid="simulated-badge"
                                className="rounded-control border border-hairline bg-white/[0.04] px-2 py-0.5 font-figure text-ui-xs text-zinc-300"
                            >
                                Simulated
                            </span>
                        )}
                    </div>
                    {isSimulatedTrade(trade) && (
                        <p
                            data-testid="fill-assumptions"
                            className="mb-4 font-figure text-ui-xs text-zinc-400"
                        >
                            {formatPaperFillAssumptions(trade.fillAssumptions ?? analysis.fillAssumptions)} · {PAPER_EXECUTION_SCOPE}
                        </p>
                    )}
                    <PaperTradeBreakdown trade={trade} />
                    <TradeSetup trade={trade} modelIdToName={modelIdToName} />

                    {/* The review. The app wrote it, and it says so with the model's name, so that it isn't taken for the trader's own note. */}
                    {postMortem?.trim() && (
                        <section className="mt-10" data-testid="trade-post-mortem">
                            <h3 className="text-ui-base font-semibold text-zinc-100 tracking-tight">Post-mortem</h3>
                            <p className="text-ui-2xs font-figure first-letter:uppercase text-zinc-500 mt-1" data-testid="trade-post-mortem-when">
                                {postMortemCreatedAt ? phtDayYear(postMortemCreatedAt) : 'date not recorded'}
                                {postMortemModel ? ` · ${modelIdToName[postMortemModel] ?? postMortemModel}` : ''}
                            </p>
                            <p className="mt-3 text-ui-base leading-relaxed text-zinc-300 whitespace-pre-wrap">{postMortem}</p>
                        </section>
                    )}

                    {/* The record from following the trade. Separate from the review above; a trade can have both. */}
                    <TrackedPostMortem
                        trade={trade}
                        username={username}
                        modelIdToName={modelIdToName}
                        title={postMortem?.trim() ? 'Tracked post-mortem' : 'Post-mortem'}
                    />

                    <TradeLessons tradeId={trade.id} username={username} />
                </div>
            </div>
        </div>
    );
};
