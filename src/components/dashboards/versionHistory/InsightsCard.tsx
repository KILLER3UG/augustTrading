import { useState, type FC } from 'react';
import type { InsightSummary } from '../../../services/learning/insights/rateInsights';
import { Server, ThumbsDown, ThumbsUp } from '../../shared/Icons';
import { SelectMenu } from '../../shared/SelectMenu';
import { CardBody, StatCard } from './StatCard';

/** Sources that are not a model. */
const PROVIDER_NAMES: Partial<Record<string, string>> = { 'pattern-memory-severity-detector': 'Severity Detector' };

type OnRate = (insightId: string, wasHelpful: boolean) => Promise<void>;

const RateButton: FC<{ label: string; Icon: typeof ThumbsUp; onClick: () => void }> = ({ label, Icon, onClick }) => (
    <button
        onClick={onClick}
        className="p-1 rounded-control text-ui-2xs bg-white/[0.05] hover:bg-white/[0.1] text-zinc-300 hover:text-zinc-100 transition-colors"
        title={label}
        aria-label={label}
    >
        <Icon className="h-3 w-3" aria-hidden="true" />
    </button>
);

const InsightReader: FC<{ insights: InsightSummary['top']; onRate: OnRate }> = ({ insights, onRate }) => {
    const [picked, setPicked] = useState(0);
    // A refresh can bring a shorter list.
    const index = Math.min(picked, insights.length - 1);
    const { id, insight, qualityScore, timesUsed, timesHelpful } = insights[index];
    const rate = (wasHelpful: boolean): void => {
        if (id) void onRate(id, wasHelpful);
    };
    return (
        <div className="flex flex-col h-full">
            <div className="pb-2">
                <SelectMenu
                    value={String(index)}
                    onChange={v => setPicked(Number(v))}
                    options={insights.map(({ category }, i) => ({
                        value: String(i),
                        label: `Insight #${i + 1} (${category})`,
                    }))}
                    aria-label="Select insight"
                    className="w-full"
                    triggerClassName="w-full rounded-control border border-hairline bg-surface-panel px-2.5 py-1.5 text-ui-sm hover:bg-zinc-800"
                />
            </div>
            <div className="border-t border-hairline py-2 overflow-y-auto max-h-[100px] custom-scrollbar">
                <p className="text-ui-xs text-zinc-300 font-figure leading-relaxed">
                    "{insight}"
                </p>
            </div>
            <div className="flex items-center justify-between border-t border-hairline py-1.5">
                <span className="text-ui-2xs text-zinc-500 font-figure">
                    {qualityScore ?? 50}/100 · {timesUsed ?? 0} used · {timesHelpful ?? 0} helpful
                </span>
                <div className="flex gap-1">
                    <RateButton label="Mark helpful" Icon={ThumbsUp} onClick={() => rate(true)} />
                    <RateButton label="Mark not helpful" Icon={ThumbsDown} onClick={() => rate(false)} />
                </div>
            </div>
        </div>
    );
};

/** Which model the lessons came from, and how good they turned out. */
const ByProvider: FC<{ byProvider: InsightSummary['byProvider'] }> = ({ byProvider }) => (
    <div className="mt-2 pt-2 border-t border-hairline">
        <div className="text-ui-2xs text-zinc-500 font-figure mb-1">BY PROVIDER</div>
        <div className="flex flex-col gap-0.5">
            {Object.entries(byProvider)
                .sort((a, b) => b[1].count - a[1].count)
                .map(([provider, stat]) => (
                    <div key={provider} className="flex items-center justify-between text-ui-2xs font-figure">
                        <span className="text-zinc-400 truncate pr-2" title={provider}>{PROVIDER_NAMES[provider] ?? provider}</span>
                        <span className="text-zinc-600 whitespace-nowrap">{stat.count} · {stat.avgQuality}/100</span>
                    </div>
                ))}
        </div>
    </div>
);

export const InsightsCard: FC<Pick<InsightSummary, 'byProvider'> & { insights: InsightSummary['top']; onRate: OnRate }> = ({ insights, byProvider, onRate }) => (
    <StatCard title="Knowledge Base" icon={<Server className="w-5 h-5" />}>
        <CardBody>
            <div className="flex items-center justify-between mb-2">
                <div className="text-2xl font-light text-white">{insights.length}</div>
                <div className="text-ui-sm text-white/40">Stored Insights</div>
            </div>
            {insights.length > 0
                ? <InsightReader insights={insights} onRate={onRate} />
                : <div className="mt-auto text-ui-sm text-white/30">No insights stored yet.</div>}
            {Object.keys(byProvider).length > 0 && <ByProvider byProvider={byProvider} />}
        </CardBody>
    </StatCard>
);
