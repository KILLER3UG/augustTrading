import type { FC } from 'react';
import type { PaperExcursionSummary } from '../../../services/paper/paperExcursion';
import { TONE, toneClass } from '../../../utils/runStatus';
import { formatLevel } from '../../../utils/verdictLevels';

interface ExtremeProps {
    tone: 'positive' | 'negative';
    label: string;
    sign: string;
    price: number;
    pct: number;
    r: number | null;
}

const Extreme: FC<ExtremeProps> = ({ tone, label, sign, price, pct, r }) => (
    <div className={`rounded-control border ${TONE[tone].softBorder} ${TONE[tone].faintSurface} p-3`}>
        <span className="block text-ui-2xs text-zinc-400">{label}</span>
        <span className={`text-ui-base font-semibold ${toneClass(tone, 'softText')}`}>
            {formatLevel(price)} ({sign}{pct.toFixed(2)}%)
        </span>
        {r !== null && (
            <span className="block text-ui-2xs text-zinc-400 mt-0.5">
                {sign}{r.toFixed(2)}R price move
            </span>
        )}
    </div>
);

/** The best and worst price while the trade was open, and where they come from. */
const PriceDuringTrade: FC<{ excursion: PaperExcursionSummary | null; isLoading: boolean }> = ({ excursion, isLoading }) => (
    <section
        className="rounded-bubble border border-hairline bg-surface-panel/50 p-5 space-y-3"
        data-testid="paper-trade-price-path"
    >
        <h3 className="text-ui-base font-semibold text-zinc-100 tracking-tight">Price during trade</h3>
        {excursion ? (
            <>
                <div className="grid grid-cols-2 gap-3 font-figure tabular-nums">
                    <Extreme tone="positive" label="Best in favor" sign="+" price={excursion.bestPrice} pct={excursion.mfePct} r={excursion.mfeR} />
                    <Extreme tone="negative" label="Worst against" sign="−" price={excursion.worstPrice} pct={excursion.maePct} r={excursion.maeR} />
                </div>
                <p className="text-ui-2xs text-zinc-500">
                    {excursion.source === 'ticks'
                        ? 'Observed across live ticks while the position was open (unleveraged price moves).'
                        : `Measured from ${excursion.candlesUsed ?? 0} ${excursion.interval ?? ''} candles${excursion.boundaryBarsIncluded ? ' (includes opening/closing bars)' : ''} — unleveraged price moves.`}
                </p>
            </>
        ) : (
            <p className="text-ui-dense text-zinc-500">
                {isLoading
                    ? 'Loading candle range for the holding window…'
                    : 'Live price extremes were not recorded for this trade and historical candles are unavailable.'}
            </p>
        )}
    </section>
);

export default PriceDuringTrade;
