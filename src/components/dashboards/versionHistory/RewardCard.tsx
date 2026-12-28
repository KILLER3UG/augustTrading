import type { FC } from 'react';
import { Area, AreaChart, ResponsiveContainer, Tooltip } from 'recharts';
import type { ReinforcementSignal } from '../../../services/learning/ReinforcementSignalService';
import { chartColor } from '../../../utils/themeColors';
import { phtClockSeconds } from '../../../utils/timezone';
import ChartFrame from '../../shared/ChartFrame';
import { AreaChart as AreaChartIcon } from '../../shared/Icons';
import { CardBody, StatCard } from './StatCard';

const RewardChart: FC<{ signals: ReinforcementSignal[] }> = ({ signals }) => {
    const line = chartColor('--color-emerald-400', '#34d399');
    return (
        <ChartFrame variant="plain" state="ready" bodyClassName="h-48 -ml-2" testId="version-history-reward-chart">
            <ResponsiveContainer width="100%" height="100%" minWidth={100}>
                <AreaChart data={signals}>
                    <defs>
                        <linearGradient id="colorReward" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="5%" stopColor={line} stopOpacity={0.3} />
                            <stop offset="95%" stopColor={line} stopOpacity={0} />
                        </linearGradient>
                    </defs>
                    <Tooltip
                        contentStyle={{ backgroundColor: chartColor('--color-zinc-900', '#161514'), border: `1px solid ${chartColor('--color-zinc-700', '#242220')}`, borderRadius: '12px' }}
                        itemStyle={{ color: chartColor('--color-zinc-300', '#c9c5bc') }}
                    />
                    <Area type="monotone" dataKey="rewardScore" stroke={line} strokeWidth={2} fillOpacity={1} fill="url(#colorReward)" />
                </AreaChart>
            </ResponsiveContainer>
        </ChartFrame>
    );
};

/** The reward of the latest closed trades. */
export const RewardCard: FC<{ signals: ReinforcementSignal[] }> = ({ signals }) => {
    const last = signals.at(-1);
    const average = last ? (signals.reduce((sum, { rewardScore }) => sum + rewardScore, 0) / signals.length).toFixed(2) : '—';
    return (
        <StatCard title="Reinforcement Loop" icon={<AreaChartIcon className="w-5 h-5" />} isLarge>
            <CardBody>
                {last ? (
                    <RewardChart signals={signals} />
                ) : (
                    <div className="h-48 w-full min-w-0 flex flex-col items-center justify-center gap-2 rounded-bubble border border-dashed border-hairline bg-surface-panel/50 text-center">
                        <AreaChartIcon className="h-6 w-6 text-zinc-500" />
                        <p className="text-ui-base font-medium text-zinc-200">No feedback yet</p>
                        <p className="max-w-[240px] text-ui-dense leading-relaxed text-zinc-500">Resolved trades will create the first reinforcement signal.</p>
                    </div>
                )}
                <div className="flex justify-between items-end mt-4">
                    <div className="text-2xl font-light text-zinc-100">
                        {average}
                        <span className="text-ui-base text-zinc-500 ml-2">Avg Reward</span>
                    </div>
                    <div className="flex flex-col items-end">
                        <div className="text-ui-sm text-zinc-500 font-figure">Real-time Feedback</div>
                        <div className="text-ui-xs text-zinc-500">{last ? `Last: ${phtClockSeconds(last.timestamp)}` : 'Awaiting first resolved trade'}</div>
                    </div>
                </div>
            </CardBody>
        </StatCard>
    );
};
