import type { FC } from 'react';
import type { LoggedTrade } from '../../../types';
import { askDesk } from '../../../utils/askDesk';
import { HarnessOptimizationCard } from '../HarnessOptimizationCard';
import { MonthlyReportCard } from '../MonthlyReportCard';
import { WeeklyReviewCard } from '../WeeklyReviewCard';
import { JournalNumbers } from './JournalNumbers';

interface AnalyticsPageProps {
    /** The active trader, who owns the prompts. */
    owner: string;
    /** Whose reports are shown. */
    username: string;
    trades: LoggedTrade[];
}

const AnalyticsPage: FC<AnalyticsPageProps> = ({ owner, username, trades }) => (
    <div className="h-full overflow-y-auto">
        <div className="p-6 sm:p-8 space-y-8">
            <HarnessOptimizationCard username={owner} />
            <WeeklyReviewCard username={username} trades={trades} />
            <MonthlyReportCard username={username} />
            <JournalNumbers trades={trades} username={username} />
            {/* Asks the desk for these numbers; its card shows them exactly as the tools return them. */}
            <section className="rounded-bubble border border-hairline bg-surface-panel/40 p-4" data-testid="journal-stats-ask">
                <h3 className="text-ui-xs font-semibold text-zinc-500">Stats — ask the desk</h3>
                <p className="mt-1 text-ui-dense text-zinc-400">
                    The desk renders win rate with its Wilson 95% CI, per-playbook attribution and the recent log as a card in the chat — the same numbers the tools return, never recomputed here.
                </p>
                <button
                    type="button"
                    data-testid="journal-stats-trigger"
                    onClick={() => askDesk('stats')}
                    className="mt-2.5 rounded-control border border-hairline px-3 py-1.5 text-ui-dense font-medium text-zinc-300 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
                >
                    Ask the desk for my stats
                </button>
            </section>
        </div>
    </div>
);

export default AnalyticsPage;
