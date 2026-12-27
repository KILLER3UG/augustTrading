import React, { useMemo } from 'react';
import { LoggedTrade } from '../../../types';
import type { PersonalizedLearningProfile } from '../../../services/learning/learningProfile/computeLearningProfile';
import { getCalibrationSummaries } from '../../../services/backtesting/ModelPerformanceService';
import { StatCard } from './StatCard';
import { getWinRateColor } from './shared';
import { readingToneClass, toneClass } from '../../../utils/runStatus';

interface TraderProfileCardsProps {
    trades: LoggedTrade[];
    closedWindowed: LoggedTrade[];
    profile: PersonalizedLearningProfile;
}

export const TraderProfileCards: React.FC<TraderProfileCardsProps> = ({
    trades, closedWindowed, profile,
}) => {
    const tideStats = useMemo(() => {
        const withAlpha = closedWindowed.filter(t => t.benchmark && Number.isFinite(t.benchmark.alphaPct));
        if (withAlpha.length === 0) return { n: 0, beatPct: null as number | null, avgAlpha: null as number | null };
        const beat = withAlpha.filter(t => (t.benchmark?.alphaPct ?? 0) > 0).length;
        const avg = withAlpha.reduce((s, t) => s + (t.benchmark?.alphaPct ?? 0), 0) / withAlpha.length;
        return { n: withAlpha.length, beatPct: Math.round((beat / withAlpha.length) * 100), avgAlpha: Math.round(avg * 10) / 10 };
    }, [closedWindowed]);

    const calibrationSummaries = useMemo(() => getCalibrationSummaries().filter(c => c.samples > 0), [trades]);

    return (
        <div className="grid grid-cols-1 gap-3 sm:gap-4">
            <StatCard
                title="Call vs tide"
                items={tideStats.n > 0 ? [
                    {
                        name: `Beat holding BTC/ETH (${tideStats.n} settled)`,
                        value: `${tideStats.beatPct}%`,
                        color: getWinRateColor(tideStats.beatPct ?? 0),
                    },
                    {
                        name: 'Average alpha vs hold',
                        value: `${(tideStats.avgAlpha ?? 0) >= 0 ? '+' : ''}${tideStats.avgAlpha}%`,
                        color: readingToneClass(tideStats.avgAlpha ?? 0),
                    },
                ] : []}
                emptyText="No benchmark-settled trades yet - outcomes verified from this version forward get a call-vs-tide reading"
            />
            <StatCard
                title="Best Coins"
                items={profile.bestCoins.slice(0, 4).map(c => ({
                    name: c.coin,
                    value: `${c.winRate}%`,
                    subtext: `(n=${c.count})`,
                    color: getWinRateColor(c.winRate)
                }))}
            />
            <StatCard
                title="Best Patterns"
                items={profile.bestPatterns.slice(0, 4).map(p => ({
                    name: p.pattern,
                    value: `${p.winRate}%`,
                    subtext: `(n=${p.count})`,
                    color: getWinRateColor(p.winRate)
                }))}
            />
            <StatCard
                title="Direction Performance"
                items={profile.bestDirections.map(d => ({
                    name: d.direction,
                    value: `${d.winRate}%`,
                    subtext: `(n=${d.count})`,
                    color: getWinRateColor(d.winRate)
                }))}
            />
            <StatCard
                title="Regime Performance"
                items={profile.bestRegimes.map(r => ({
                    name: r.regime,
                    value: `${r.winRate}%`,
                    subtext: `(n=${r.count})`,
                    color: getWinRateColor(r.winRate)
                }))}
            />
            <StatCard
                title="Model calibration (Brier)"
                items={calibrationSummaries.slice(0, 6).map(c => ({
                    name: c.provider,
                    value: c.brierScore !== null ? c.brierScore.toFixed(3) : '-',
                    subtext: `${c.verdict === 'calibrated' ? 'calibrated' : c.verdict.replace('-', ' ')}${c.highGap !== null ? ` - High gap ${c.highGap > 0 ? '+' : ''}${c.highGap}%` : ''} (n=${c.samples})`,
                    color: c.verdict === 'overconfident'
                        ? toneClass('negative')
                        : c.verdict === 'underconfident'
                            ? 'text-zinc-300'
                            : c.verdict === 'calibrated'
                                ? toneClass('positive')
                                : 'text-zinc-500',
                }))}
                emptyText="Close trades to measure whether model confidence means anything - lower Brier = better calibrated (chance ~0.25)"
            />
        </div>
    );
};

export default TraderProfileCards;
