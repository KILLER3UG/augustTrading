/** The System tab of the Learning page: what August has learned and stored, and which version is running. */

import type { FC } from 'react';
import { APP_VERSION } from '../../constants/version';
import { highConfidenceWinRate } from '../../services/validation/calibrationStore';
import { fmtPercent } from '../../utils/formatters';
import { Brain, Server, Target } from '../shared/Icons';
import { InsightsCard } from './versionHistory/InsightsCard';
import { RewardCard } from './versionHistory/RewardCard';
import { BigNumber, CardBody, StatCard } from './versionHistory/StatCard';
import { useSystemStats } from './versionHistory/useSystemStats';

const GRID = 'grid grid-cols-1 md:grid-cols-3 gap-4 h-full animate-fade-in';

export const VersionHistoryDashboard: FC = () => {
    const { signals, calibration, insights, byProvider, memory, itemCount, rate } = useSystemStats();
    const winRate = calibration ? highConfidenceWinRate(calibration) : null;

    return (
        <div className="flex flex-col gap-4 bg-surface-page" data-testid="system-intelligence-embedded">
            <div className="flex items-center justify-between gap-3 border-b border-hairline pb-2.5">
                <div className="flex items-center gap-2.5">
                    <div className="rounded-control border border-zinc-700 bg-zinc-800 p-1.5">
                        <Brain className="h-4 w-4 text-zinc-300" />
                    </div>
                    <div>
                        <h2 className="text-ui-caption font-medium text-zinc-100">System Intelligence</h2>
                        <p className="text-ui-2xs font-figure text-zinc-500">Learning &amp; runtime overview</p>
                    </div>
                </div>
                <span aria-label="System version" className="rounded-control border border-hairline bg-surface-panel px-2.5 py-1 font-figure text-ui-dense text-zinc-300">
                    v{APP_VERSION}
                </span>
            </div>

            <div className={GRID}>
                <RewardCard signals={signals} />
                <StatCard title="Bayesian Confidence" icon={<Target className="w-5 h-5" />}>
                    <BigNumber
                        value={winRate != null ? fmtPercent(winRate, 0) : 'No data'}
                        subtitle={winRate != null ? 'High-confidence outcomes' : 'Log resolved high-confidence trades to calibrate'}
                    />
                </StatCard>
                <InsightsCard insights={insights} byProvider={byProvider} onRate={rate} />
                <StatCard title="Cross-Session Memory" icon={<Server className="w-5 h-5" />}>
                    <BigNumber
                        value={memory.enabledCount > 0 ? `${memory.enabledCount} active` : 'No files'}
                        subtitle={memory.enabledCount > 0
                            ? `${memory.charCount.toLocaleString()} chars in the enabled files — a send reads a budgeted slice, not the store`
                            : 'Enable memory files to add notebook context'}
                    />
                </StatCard>
            </div>

            <div className={GRID}>
                <StatCard title="Unified Storage" icon={<Server className="w-5 h-5" />}>
                    <CardBody>
                        <div className="mt-1">
                            <span className="text-3xl font-light text-white">{itemCount}</span>
                            <span className="text-ui-sm text-zinc-400 ml-2">Items</span>
                        </div>
                        <div className="mt-2 text-ui-sm text-white/40">Across IndexedDB & Local</div>
                    </CardBody>
                </StatCard>
            </div>
        </div>
    );
};
