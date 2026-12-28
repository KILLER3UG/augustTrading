import React from 'react';
import type { ChartInterval } from '../../../utils/chartIntervals';
import SessionChip from '../../shared/SessionChip';
import BiasChips from '../BiasChips';

/** The direction of the market on each timeframe, and which trading session is open. */
const MarketReadRow: React.FC<{ symbol: string; interval: ChartInterval }> = ({ symbol, interval }) => (
    <div className="flex min-w-0 items-center" data-testid="bias-row">
        <div className="min-w-0 flex-1">
            <BiasChips symbol={symbol} interval={interval} />
        </div>
        <div className="shrink-0 pr-2">
            <SessionChip />
        </div>
    </div>
);

export default MarketReadRow;
