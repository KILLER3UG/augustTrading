import React from 'react';
import type { LoggedTrade } from '../../types';
import EntryContext from './paperTrade/EntryContext';
import OutcomeStory from './paperTrade/OutcomeStory';
import PriceDuringTrade from './paperTrade/PriceDuringTrade';
import { attributionOf, entryIndicatorsOf, exitIndicatorsOf } from './paperTrade/figures';
import { useExcursion } from './paperTrade/useExcursion';
import { TradeIndicatorComparison } from './TradeIndicatorComparison';

/** Everything known about a paper trade: why it was opened, how it ended, and what the price did meanwhile. */
export const PaperTradeBreakdown: React.FC<{ trade: LoggedTrade }> = ({ trade }) => {
    const { excursion, isLoading } = useExcursion(trade);
    const { paper } = trade;
    if (!paper) return null;
    const thesis = paper.thesis?.trim();

    return (
        <div className="mt-6 space-y-6" data-testid="paper-trade-breakdown">
            {thesis && (
                <section data-testid="paper-trade-thesis">
                    <h3 className="text-ui-base font-semibold text-zinc-100 tracking-tight">Thesis</h3>
                    <p className="mt-2 text-ui-base leading-relaxed text-zinc-300 whitespace-pre-wrap">{thesis}</p>
                </section>
            )}
            <OutcomeStory trade={trade} paper={paper} />
            <PriceDuringTrade excursion={excursion} isLoading={isLoading} />
            {paper.entryContext && <EntryContext context={paper.entryContext} />}
            <TradeIndicatorComparison
                entry={entryIndicatorsOf(trade, paper)}
                exit={exitIndicatorsOf(trade, paper)}
                attribution={attributionOf(trade, paper, excursion)}
            />
        </div>
    );
};
