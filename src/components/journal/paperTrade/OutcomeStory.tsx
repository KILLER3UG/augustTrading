import type { FC, ReactNode } from 'react';
import type { LoggedTrade } from '../../../types';
import { summarizePaperOutcome } from '../../../services/paper/paperExcursion';
import { fmtSignedR } from '../../../utils/riskReward';
import { phtStamp } from '../../../utils/timezone';
import { formatLevel } from '../../../utils/verdictLevels';
import { exitProfitPct, pnlTone, priceMovePct, profitPct, signedPct, signedUsd } from './figures';

type PaperExit = ReturnType<typeof summarizePaperOutcome>['exits'][number];

const EXIT_LABEL: Record<PaperExit['exitReason'], string> = {
    tp: 'Target hit',
    sl: 'Stop hit',
    manual_close: 'Closed by hand',
    liquidation: 'Liquidated',
};

const Figure: FC<{ label: string; tone: string; detail?: ReactNode; children: ReactNode }> = ({ label, tone, detail, children }) => (
    <div className="rounded-control border border-hairline bg-surface-page p-3">
        <span className="block text-ui-2xs text-zinc-500">{label}</span>
        <span className={`text-ui-base font-semibold ${tone}`}>{children}</span>
        {detail && <span className="block text-ui-2xs text-zinc-500 mt-0.5">{detail}</span>}
    </div>
);

const ExitRow: FC<{ exit: PaperExit; leverage?: number }> = ({ exit, leverage }) => {
    const pct = exitProfitPct(exit, leverage);
    return (
        <li className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-hairline bg-surface-page px-3 py-2">
            <span className="text-zinc-300">
                <span className="font-medium text-zinc-100">{EXIT_LABEL[exit.exitReason]}</span>
                {' @ '}
                {formatLevel(exit.exitPrice)}
                <span className="text-zinc-500"> · {phtStamp(exit.closedAt)}</span>
            </span>
            <span className="flex items-center gap-3">
                <span className="text-zinc-500">fees ${exit.feesUsd.toFixed(2)}</span>
                <span className={`font-semibold ${pnlTone(exit.netPnlUsd)}`}>
                    {signedUsd(exit.netPnlUsd)}
                    {pct ? ` (${pct})` : ''}
                </span>
            </span>
        </li>
    );
};

interface OutcomeStoryProps {
    trade: LoggedTrade;
    paper: NonNullable<LoggedTrade['paper']>;
}

/** How the trade ended: in words, in numbers, and exit by exit. */
const OutcomeStory: FC<OutcomeStoryProps> = ({ trade, paper }) => {
    const summary = summarizePaperOutcome(trade);
    const pct = profitPct(trade, paper);
    const pricePct = priceMovePct(paper);
    return (
        <section
            className="rounded-bubble border border-hairline bg-surface-panel/50 p-5 space-y-4"
            data-testid="paper-trade-outcome-story"
        >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-ui-base font-semibold text-zinc-100 tracking-tight">What happened</h3>
                {summary.durationLabel && (
                    <span className="font-figure text-ui-xs tabular-nums text-zinc-500">
                        Held {summary.durationLabel}
                    </span>
                )}
            </div>

            <p className="text-ui-sm leading-relaxed text-zinc-300">{summary.headline}</p>
            {summary.costNote && (
                <p className="font-figure text-ui-xs tabular-nums text-zinc-500">{summary.costNote}</p>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1 font-figure tabular-nums">
                <Figure label="Profit ($)" tone={pnlTone(paper.netPnlUsd)}>{signedUsd(paper.netPnlUsd)}</Figure>
                <Figure
                    label="Profit (%)"
                    tone={pct !== null ? pnlTone(pct) : 'text-zinc-300'}
                    detail={pricePct !== null && `${signedPct(pricePct)} price`}
                >
                    {pct !== null ? signedPct(pct) : '—'}
                </Figure>
                <Figure label="Realized R" tone={pnlTone(paper.rMultiple)}>{fmtSignedR(paper.rMultiple)}</Figure>
                <Figure label="Fees & funding" tone="text-zinc-300">{signedUsd(-(paper.feesUsd + paper.fundingPaidUsd))}</Figure>
            </div>

            <div className="pt-2 border-t border-hairline space-y-2" data-testid="paper-trade-exits">
                <span className="block text-ui-2xs font-semibold text-zinc-500">
                    Exit breakdown ({summary.exits.length}{summary.stillOpen ? ' + open remainder' : ''})
                </span>
                <ul className="space-y-1.5 font-figure text-ui-xs tabular-nums">
                    {summary.exits.map((exit, i) => (
                        <ExitRow key={`${exit.exitReason}-${exit.closedAt}-${i}`} exit={exit} leverage={trade.leverage} />
                    ))}
                    {summary.stillOpen && (
                        <li className="flex items-center justify-between rounded-control border border-hairline bg-surface-page px-3 py-2 text-zinc-400">
                            <span>Remaining position still open in paper account</span>
                            <span className="text-zinc-500">Not counted in W/L yet</span>
                        </li>
                    )}
                </ul>
            </div>
        </section>
    );
};

export default OutcomeStory;
