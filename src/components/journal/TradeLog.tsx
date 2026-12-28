import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Virtuoso } from 'react-virtuoso';
import type { LoggedTrade } from '../../types';
import { BulkDeleteCard } from './tradeLog/BulkDeleteCard';
import { NoMatchingTrades, NoTradesYet, NothingClassified } from './tradeLog/EmptyTradeList';
import { SelectedActions } from './tradeLog/SelectedActions';
import { TradeDetail } from './tradeLog/TradeDetail';
import { anyClassified, matchesFilter, NO_FILTER, type TradeFilter } from './tradeLog/filterTrades';
import { TradeFilters } from './tradeLog/TradeFilters';
import { UndoBanners } from './tradeLog/UndoBanners';
import { useBulkDelete } from './tradeLog/useBulkDelete';
import { TradeLogRow } from './TradeLogRow';

interface TradeLogContentProps {
    trades: LoggedTrade[];
    onDeleteTrades: (ids: string[]) => void;
    /** Not used at present. */
    onClearAllTrades?: () => void;
    /** Puts deleted trades back. Without it, only the notes are written. */
    onRestoreTrades?: (trades: LoggedTrade[]) => void;
    modelIdToName: Record<string, string>;
    onUpdateInsights: (ids: string[]) => void;
    isSummarizing?: boolean;
    currentInsightIds: string[];
    /** Whose records and lessons to show with a trade that names no profile. */
    username?: string;
    onDocumentOpenChange?: (open: boolean) => void;
}

/** The trade log: the list with its filters and selection, or one trade on the full page. */
const TradeLogContent: React.FC<TradeLogContentProps> = ({
    trades, onDeleteTrades, onRestoreTrades, modelIdToName, onUpdateInsights, isSummarizing, currentInsightIds, username,
    onDocumentOpenChange,
}) => {
    const [detailTradeId, setDetailTradeId] = useState<string | null>(null);
    const [selectedIds, setSelectedIds] = useState<string[]>([]);
    const [filter, setFilter] = useState<TradeFilter>(NO_FILTER);
    const bulk = useBulkDelete({
        trades, selectedIds, clearSelection: () => setSelectedIds([]), username, onDeleteTrades, onRestoreTrades,
    });

    useEffect(() => {
        onDocumentOpenChange?.(!!detailTradeId);
        return () => onDocumentOpenChange?.(false);
    }, [detailTradeId, onDocumentOpenChange]);

    const filteredTrades = useMemo(() => trades.filter(trade => matchesFilter(trade, filter)), [trades, filter]);

    const handleSelect = useCallback((id: string) => {
        setSelectedIds(prev => prev.includes(id) ? prev.filter(tradeId => tradeId !== id) : [...prev, id]);
    }, []);

    const detailTrade = trades.find(t => t.id === detailTradeId);
    if (detailTrade) {
        return (
            <TradeDetail
                trade={detailTrade}
                onBack={() => setDetailTradeId(null)}
                modelIdToName={modelIdToName}
                username={detailTrade.profileUsername || username}
            />
        );
    }

    const changeFilter = (change: Partial<TradeFilter>): void => setFilter(prev => ({ ...prev, ...change }));

    return (
        <div className="flex flex-col h-full bg-transparent w-full max-w-4xl mx-auto">
            <TradeFilters filter={filter} onChange={changeFilter} />
            <UndoBanners bulk={bulk} />

            {currentInsightIds.length > 0 && (
                <div className="px-8 pb-4 shrink-0">
                    <button
                        onClick={() => setSelectedIds(currentInsightIds.filter(id => trades.some(t => t.id === id)))}
                        className="text-ui-sm text-zinc-400 hover:text-zinc-200 transition-colors"
                    >
                        Select {currentInsightIds.length} memory trades
                    </button>
                </div>
            )}

            {selectedIds.length > 0 && (
                <SelectedActions
                    selectedIds={selectedIds}
                    currentInsightIds={currentInsightIds}
                    isSummarizing={isSummarizing}
                    onUpdateInsights={() => onUpdateInsights(selectedIds)}
                    isDeleteOpen={bulk.isOpen}
                    onDelete={bulk.open}
                />
            )}
            {selectedIds.length > 0 && bulk.isOpen && <BulkDeleteCard count={selectedIds.length} bulk={bulk} />}

            <div className="flex-1 overflow-hidden px-8 pb-8">
                {trades.length === 0 ? (
                    <NoTradesYet />
                ) : filteredTrades.length === 0 && filter.type !== 'all' && !anyClassified(trades) ? (
                    <NothingClassified tradeCount={trades.length} onShowAll={() => changeFilter({ type: 'all' })} />
                ) : filteredTrades.length === 0 ? (
                    <NoMatchingTrades onClear={() => setFilter(NO_FILTER)} />
                ) : (
                    <div className="h-full rounded-bubble border border-hairline bg-surface-panel overflow-hidden flex flex-col">
                        <Virtuoso
                            style={{ height: '100%' }}
                            data={filteredTrades}
                            itemContent={(_index, trade) => (
                                <div className="border-b border-hairline last:border-b-0">
                                    <TradeLogRow
                                        trade={trade}
                                        // The same function for every row, so that rows aren't drawn again.
                                        onOpenDetail={setDetailTradeId}
                                        isSelected={selectedIds.includes(trade.id)}
                                        onSelect={handleSelect}
                                        isInsight={currentInsightIds.includes(trade.id)}
                                    />
                                </div>
                            )}
                        />
                    </div>
                )}
            </div>
        </div>
    );
};

export default React.memo(TradeLogContent);
