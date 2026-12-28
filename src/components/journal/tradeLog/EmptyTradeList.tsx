import React from 'react';
import { askDeskDraft, openSettingsSection } from '../../../utils/askDesk';
import { Bookmark } from '../../shared/Icons';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';

const icon = <Bookmark className="w-8 h-8" aria-hidden="true" />;

/** No trade was ever logged. */
export const NoTradesYet: React.FC = () => (
    <div className="h-full rounded-bubble border border-hairline bg-surface-panel overflow-hidden flex flex-col">
        <EmptyState
            icon={icon}
            title="No trades logged yet"
            description="Ask August for a setup and track the plan, or bring in the fills you already traded."
            action={
                <button
                    type="button"
                    data-testid="journal-empty-ask"
                    onClick={() => askDeskDraft('Find me a clean setup on BTC with entry, stop and target.')}
                    className="inline-flex h-8 items-center rounded-control bg-zinc-100 px-3 text-ui-sm font-medium text-zinc-950 transition-colors hover:bg-white"
                >
                    Ask August for a setup
                </button>
            }
            secondaryAction={
                <button
                    type="button"
                    data-testid="journal-empty-import"
                    onClick={() => openSettingsSection('actions')}
                    className="inline-flex h-8 items-center rounded-control border border-hairline px-3 text-ui-sm text-zinc-300 transition-colors hover:bg-zinc-800"
                >
                    Import exchange fills CSV
                </button>
            }
            className="flex-1"
        />
    </div>
);

/** The class filter finds nothing because no trade has a class. That says nothing about how the trader traded. */
export const NothingClassified: React.FC<{ tradeCount: number; onShowAll: () => void }> = ({ tradeCount, onShowAll }) => (
    <EmptyState
        icon={icon}
        title="Nothing is classified yet"
        description={`None of the ${tradeCount} logged ${tradeCount === 1 ? 'trade has' : 'trades have'} a scalp/swing label. Verdicts are classified when they finalize, so these predate that — an empty list here says nothing about how you traded.`}
        action={
            <button
                type="button"
                data-testid="journal-clear-type-filter"
                onClick={onShowAll}
                className="px-3 py-1.5 text-ui-sm font-medium rounded-full bg-zinc-800 text-zinc-100 hover:bg-zinc-700 transition-colors"
            >
                Show all trades
            </button>
        }
        className="h-full"
    />
);

export const NoMatchingTrades: React.FC<{ onClear: () => void }> = ({ onClear }) => (
    <EmptyState
        icon={icon}
        title="No matching trades"
        description="Nothing matches the current filters."
        action={
            <Button
                size="md"
                data-testid="journal-clear-filters"
                onClick={onClear}
            >
                Clear filters
            </Button>
        }
        className="h-full"
    />
);
