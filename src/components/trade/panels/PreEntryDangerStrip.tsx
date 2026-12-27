/**
 * PreEntryDangerStrip — compact monochrome pre-entry danger & BTC/OI readout
 * mounted on TradeProposalCard right above execution buttons.
 *
 * Lazy-imports `paperIndicatorSnapshot` so TA libraries stay out of the startup
 * bundle, and transparently discloses when live indicators are still loading
 * or unavailable. Informational only — never blocks the trader.
 */

import React, { useEffect, useState } from 'react';
import type { TradeIndicatorSnapshot } from '../../../types/paper';
import type { TradeProposal } from '../../../services/trade/proposedTrade';
import { getCachedPaperAccountView, getPaperAccount } from '../../../services/paper/PaperBrokerService';
import type { HeatPositionInput } from '../../../services/paper/preTradeHooksCore';
import { evaluatePreEntryDanger } from '../../../services/trade/preEntryDangerCheck';
import { toneClass } from '../../../utils/runStatus';

interface PreEntryDangerStripProps {
    proposal: TradeProposal;
    riskPercent: number;
    /** Optional pre-fetched snapshot for deterministic SSR/unit tests. */
    initialIndicators?: TradeIndicatorSnapshot | null;
    initialPositions?: readonly HeatPositionInput[];
    initialEquityUsd?: number;
}

export const PreEntryDangerStrip: React.FC<PreEntryDangerStripProps> = ({
    proposal,
    riskPercent,
    initialIndicators,
    initialPositions,
    initialEquityUsd,
}) => {
    const [indicators, setIndicators] = useState<TradeIndicatorSnapshot | null>(initialIndicators ?? null);
    const [positions, setPositions] = useState<readonly HeatPositionInput[]>(initialPositions ?? []);
    const [equityUsd, setEquityUsd] = useState<number | undefined>(initialEquityUsd);
    const [loading, setLoading] = useState(initialIndicators === undefined && typeof window !== 'undefined');

    const side: 'long' | 'short' = proposal.direction === 'Short' ? 'short' : 'long';

    useEffect(() => {
        if (initialIndicators !== undefined) {
            setIndicators(initialIndicators);
            setLoading(false);
            return;
        }
        if (typeof window === 'undefined') {
            setLoading(false);
            return;
        }
        let alive = true;
        setIndicators(null);
        setLoading(true);
        void Promise.all([
            import('../../../services/paper/paperIndicatorSnapshot')
                .then(m => m.captureLiveIndicatorSnapshot({
                    symbol: proposal.symbol,
                    side,
                    asOfMs: Date.now(),
                }))
                .catch(() => undefined),
            getPaperAccount().catch(() => null),
        ]).then(([snap, acct]) => {
            if (!alive) return;
            setIndicators(snap ?? null);
            if (acct) {
                setPositions(acct.positions.map(p => ({ symbol: p.symbol, side: p.side, riskUsd: p.riskUsd })));
                const liveEquity = getCachedPaperAccountView()?.equity;
                setEquityUsd(liveEquity && liveEquity > 0 ? liveEquity : acct.cashBalanceUsd);
            }
            setLoading(false);
        });
        return () => { alive = false; };
    }, [proposal.symbol, side, initialIndicators]);

    const result = evaluatePreEntryDanger({
        symbol: proposal.symbol,
        side,
        entry: proposal.entry,
        stopLoss: proposal.stopLoss,
        takeProfits: proposal.takeProfits,
        riskPct: riskPercent,
        indicators,
        openPositions: positions,
        equityUsd,
    });

    if (loading && result.flags.length === 0) {
        return (
            <p className="mt-2 font-figure text-ui-2xs text-zinc-500" data-testid="pre-entry-danger-loading">
                Checking entry stop-in-ATR, BTC tide, OI quadrant, and funding…
            </p>
        );
    }

    const showUnavailable = !loading && result.unavailableNotes.length > 0;
    if (result.flags.length === 0 && !showUnavailable) {
        return null;
    }

    return (
        <div
            data-testid="pre-entry-danger-strip"
            className="mt-2.5 rounded-control border border-hairline bg-surface-page px-2.5 py-2 space-y-1.5"
        >
            {result.flags.length > 0 && (
                <>
                    <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-ui-2xs font-semibold text-zinc-400">Pre-entry checks</span>
                        {result.flags.map(flag => (
                            <span
                                key={flag.code}
                                title={flag.detail}
                                data-testid={`danger-flag-${flag.code}`}
                                className={`rounded-badge border border-hairline px-1.5 py-0.5 font-figure text-ui-2xs ${
                                    flag.severity === 'high'
                                        ? `${toneClass('negative', 'surface')} ${toneClass('negative')}`
                                        : 'bg-surface-panel text-zinc-300'
                                }`}
                            >
                                {flag.label}
                            </span>
                        ))}
                    </div>
                    <p className="text-ui-2xs text-zinc-500">
                        {result.flags.map(f => f.detail).join(' ')}
                    </p>
                </>
            )}
            {loading && (
                <p className="font-figure text-ui-2xs text-zinc-500" data-testid="pre-entry-danger-loading">
                    Checking live entry indicators…
                </p>
            )}
            {showUnavailable && (
                <p className="text-ui-2xs text-zinc-500" data-testid="pre-entry-danger-unavailable">
                    {result.unavailableNotes.join(' ')}
                </p>
            )}
        </div>
    );
};
