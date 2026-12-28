import type { FC, ReactNode } from 'react';
import type { PaperEntryContext } from '../../../types';

const Fact: FC<{ label: string; children: ReactNode }> = ({ label, children }) => (
    <div className="rounded-control border border-hairline bg-surface-page p-2.5">
        <span className="block text-ui-2xs text-zinc-500">{label}</span>
        <span className="text-zinc-200">{children}</span>
    </div>
);

/** The market and the account when the trade was opened. */
const EntryContext: FC<{ context: PaperEntryContext }> = ({ context }) => (
    <section
        className="rounded-bubble border border-hairline bg-surface-panel/50 p-5 space-y-3"
        data-testid="paper-trade-entry-context"
    >
        <h3 className="text-ui-base font-semibold text-zinc-100 tracking-tight">Entry snapshot (training features)</h3>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-figure text-ui-xs tabular-nums">
            <Fact label="Order / Session">{context.orderType} · {context.sessionUtc} ({String(context.entryHourUtc).padStart(2, '0')}h UTC)</Fact>
            <Fact label="Regime">{context.regime ?? '—'}</Fact>
            <Fact label="Risk / Heat">
                {context.riskPctOfEquity !== undefined ? `${context.riskPctOfEquity.toFixed(2)}%` : '—'}
                {context.openPositionsAtEntry !== undefined ? ` · ${context.openPositionsAtEntry} open` : ''}
            </Fact>
            <Fact label="Funding / Spread">
                {context.fundingRateAtEntry !== undefined ? `${(context.fundingRateAtEntry * 100).toFixed(4)}%` : '—'}
                {context.spreadBps !== undefined ? ` · ${context.spreadBps.toFixed(1)} bps` : ''}
            </Fact>
        </div>
    </section>
);

export default EntryContext;
