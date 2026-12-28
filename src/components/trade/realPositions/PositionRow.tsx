import type { FC } from 'react';
import type { ExchangePosition } from '../../../types/exchange';
import { fmtPrice } from '../../../utils/formatters';
import { outcomeChip, outcomeText } from '../../../utils/outcomeTone';
import { display } from '../../../utils/symbol';
import { Button } from '../../ui/Button';
import { fmtSignedUsd } from './fmtUsd';

interface PositionRowProps {
    position: ExchangePosition;
    isBusy: boolean;
    onOpenChart: () => void;
    /** Prepares the close of a part of the position. The trader confirms it afterwards. */
    onClose: (fraction: 0.25 | 0.5 | 1) => void;
}

const PositionRow: FC<PositionRowProps> = ({ position, isBusy, onOpenChart, onClose }) => (
    <li className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2">
        <div className="flex flex-wrap items-center gap-2 font-figure">
            <button type="button" onClick={onOpenChart} className="font-semibold text-zinc-100 hover:underline">
                {display(position.symbol)}
            </button>
            <span className={`rounded-badge px-1.5 py-0.5 text-ui-2xs ${outcomeChip(position.side === 'long' ? 'win' : 'loss')}`}>
                {position.side === 'long' ? 'Long' : 'Short'} {position.leverage}x
            </span>
            <span className="text-zinc-400">Qty {position.quantity} · Entry {fmtPrice(position.entryPrice)} · Mark {fmtPrice(position.markPrice)}</span>
            {position.liquidationPrice !== null && (
                <span className="text-zinc-500">Liq {fmtPrice(position.liquidationPrice)}</span>
            )}
        </div>
        <div className="flex items-center gap-2">
            <span className={`font-figure font-semibold ${outcomeText(position.unrealizedPnlUsd > 0 ? 'win' : position.unrealizedPnlUsd < 0 ? 'loss' : 'even')}`}>
                {fmtSignedUsd(position.unrealizedPnlUsd)}
            </span>
            <Button onClick={() => onClose(0.25)} disabled={isBusy}>25%</Button>
            <Button onClick={() => onClose(0.5)} disabled={isBusy}>50%</Button>
            <Button onClick={() => onClose(1)} disabled={isBusy}>Close</Button>
        </div>
    </li>
);

export default PositionRow;
