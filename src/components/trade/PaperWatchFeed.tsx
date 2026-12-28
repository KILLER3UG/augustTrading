/** The Live watch tab under the chart: what happens to open paper trades, and the switches of August's supervisor. */
import React, { useEffect, useState } from 'react';
import { getTradeSupervisorStatus, type TradeSupervisorStatus } from '../../services/paper/paperTradeSupervisor';
import {
    getRecentTradeWatchEvents, readProfileWatchConfig, subscribeTradeWatchUi, writeProfileWatchConfig,
} from '../../services/paper/paperTradeWatchBus';
import type { SupervisorAction, TradeWatchEvent, TradeWatchEventKind } from '../../services/paper/paperTradeWatchCore';
import { subscribeAutonomy } from '../../services/trade/autonomySettings';
import { outcomeChip } from '../../utils/outcomeTone';
import { toneClass } from '../../utils/runStatus';
import { display } from '../../utils/symbol';

const SHOWN_EVENTS = 50;

const KIND_LABEL: Record<TradeWatchEventKind, string> = {
    order_filled: 'Filled',
    position_closed: 'Closed',
    r_milestone: 'R level',
    sl_proximity: 'Near SL',
    tp_proximity: 'Near TP',
    profit_giveback: 'Giveback',
    btc_shock: 'BTC shock',
    candle_close: 'Candle close',
    supervisor_action: 'Supervisor',
};

const ACTION_LABEL: Record<SupervisorAction, string> = {
    HOLD: 'Hold',
    TRAIL_BE: 'Trail BE',
    MODIFY_SL: 'Tighten SL',
    PARTIAL_TP: 'Partial TP',
    CUT_EARLY: 'Cut early',
};

const timeOf = (ms: number): string => new Date(ms).toLocaleTimeString('en-US', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

const badgeClass = ({ severity, kind, unrealizedR = 0 }: TradeWatchEvent): string => {
    if (severity === 'urgent') return outcomeChip('loss');
    if (kind === 'tp_proximity' || (kind === 'r_milestone' && unrealizedR > 0)) return outcomeChip('win');
    return 'bg-zinc-800 text-zinc-300';
};

const statusText = (status: TradeSupervisorStatus | null): string => {
    if (status?.autonomyRefusal) return `In-app AI paused (${status.autonomyRefusal}) · external watch active`;
    if (status?.inAppSeatAvailable) return `In-app supervisor: ${status.seatLabel ?? 'active'}`;
    return 'Live tape active · external agents wake via paper_watch / august-cli watch-trades';
};

const EventRow: React.FC<{ event: TradeWatchEvent; onChangeSymbol: (symbol: string) => void }> = ({ event, onChangeSymbol }) => (
    <li className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-hairline px-3 py-2 text-ui-xs last:border-b-0">
        <span className="shrink-0 font-figure text-ui-2xs text-zinc-500">{timeOf(event.at)}</span>
        <button
            type="button" title="Show this coin on the chart" onClick={() => onChangeSymbol(event.symbol)}
            className="h-6 rounded-control px-1 font-semibold text-zinc-200 transition-colors hover:bg-white/[0.06]"
        >
            {display(event.symbol)}
        </button>
        <span className={`rounded-badge px-1.5 py-0.5 text-ui-2xs ${badgeClass(event)}`}>
            {event.action ? ACTION_LABEL[event.action] : KIND_LABEL[event.kind]}
        </span>
        <span className={`min-w-0 flex-1 ${event.severity === 'urgent' ? toneClass('negative') : 'text-zinc-300'}`}>
            {event.summary}
        </span>
    </li>
);

interface PaperWatchFeedProps {
    username: string;
    onChangeSymbol: (symbol: string) => void;
}

const newestFirst = (username: string): TradeWatchEvent[] =>
    getRecentTradeWatchEvents({ profile: username, limit: SHOWN_EVENTS }).reverse();

export const PaperWatchFeed: React.FC<PaperWatchFeedProps> = ({ username, onChangeSymbol }) => {
    const [config, setConfig] = useState(() => readProfileWatchConfig(username));
    const [events, setEvents] = useState(() => newestFirst(username));
    const [status, setStatus] = useState<TradeSupervisorStatus | null>(null);

    useEffect(() => {
        let isCurrent = true;
        const refresh = (): void => {
            setConfig(readProfileWatchConfig(username));
            setEvents(newestFirst(username));
        };
        const refreshStatus = (): void => {
            const show = (next: TradeSupervisorStatus | null): void => { if (isCurrent) setStatus(next); };
            void getTradeSupervisorStatus(username).then(show, () => show(null));
        };
        refresh();
        refreshStatus();
        const unsubscribeEvents = subscribeTradeWatchUi(refresh);
        const unsubscribeAutonomy = subscribeAutonomy(refreshStatus);
        return () => {
            isCurrent = false;
            unsubscribeEvents();
            unsubscribeAutonomy();
        };
    }, [username]);

    const { enabled, autoManage, candleReviewTf } = config;
    const supervisorText = statusText(status);
    return (
        <div data-testid="paper-watch-feed" className="flex flex-col">
            <div className="flex flex-wrap items-center gap-1.5 border-b border-hairline px-3 py-1.5 text-ui-2xs">
                <button
                    type="button" data-testid="paper-watch-toggle" aria-pressed={enabled}
                    title="August's own model reviews open paper trades when something happens to them. It uses your AI provider."
                    onClick={() => writeProfileWatchConfig({ enabled: !enabled }, username)}
                    className={`h-6 rounded-control border border-hairline px-2 transition-colors ${enabled ? 'bg-zinc-800 text-zinc-100' : 'bg-surface-panel text-zinc-500 hover:text-zinc-200'}`}
                >
                    Auto-watch: {enabled ? 'On' : 'Off'}
                </button>
                <button
                    type="button" data-testid="paper-watch-mode" disabled={!enabled}
                    title="Full auto lets the in-app supervisor cut early, trail stop to breakeven, or trim partials on paper trades"
                    onClick={() => writeProfileWatchConfig({ autoManage: !autoManage }, username)}
                    className="h-6 rounded-control border border-hairline bg-surface-panel px-2 text-zinc-300 transition-colors hover:bg-zinc-800 disabled:opacity-40"
                >
                    {autoManage ? 'Full auto' : 'Alert only'}
                </button>
                <button
                    type="button" data-testid="paper-watch-tf" disabled={!enabled}
                    title="Closed candle cadence that wakes the supervisor while a position is open"
                    onClick={() => writeProfileWatchConfig({ candleReviewTf: candleReviewTf === '5m' ? '15m' : '5m' }, username)}
                    className="h-6 rounded-control border border-hairline bg-surface-panel px-2 text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-40"
                >
                    {candleReviewTf} review
                </button>
                <span className="ml-auto truncate text-zinc-500" title={supervisorText}>{supervisorText}</span>
            </div>
            {events.length === 0 ? (
                <p className="px-3 py-4 text-ui-xs text-zinc-500">
                    Watching live prices for {username}. Events appear here on fills, 5m/15m closes, R milestones, profit giveback, BTC shocks, near-SL warnings, and supervisor actions.
                </p>
            ) : (
                <ul>
                    {events.map(event => <EventRow key={event.id} event={event} onChangeSymbol={onChangeSymbol} />)}
                </ul>
            )}
        </div>
    );
};
