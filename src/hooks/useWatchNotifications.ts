import { useEffect } from 'react';
import * as watchService from '../services/trade/watchService';
import * as levelWatch from '../services/trade/levelWatchService';
import { raiseAlert, subscribeAlerts } from '../services/infrastructure/alertService';
import { setActiveSymbol } from '../services/trade/chatStore';
import type { useToastActions } from '../components/shared/Toast';

/**
 * The model's watches and the trade-plan level hits subscribe HERE, on the
 * surface that never unmounts — but only for the alert: the harness RECORD
 * is queued by the services themselves at the moment the state is deleted or
 * latched, so no trigger's record can depend on any component being mounted
 * (the review's zero-listener class). Every alert meant for the window (these,
 * standing triggers and market scans) is painted here as a toast.
 */
export function useWatchNotifications(toast: ReturnType<typeof useToastActions>): void {
    useEffect(() => {
        const unwatch = watchService.subscribe((fired) => {
            if (fired.expired) return; // a lapse is recorded in the thread; an OS banner for it is noise
            const w = fired.watch;
            const cond = w.kind === 'price'
                ? `${w.symbol} ${w.condition} ${w.price}${fired.price !== null ? ` (now ${fired.price})` : ''}`
                : `${w.symbol} scheduled re-check is due`;
            void raiseAlert({ title: 'August watch', body: `${cond} — ${w.note}`, tag: w.id, symbol: w.symbol });
        });
        const unlevel = levelWatch.subscribe((hit, plan) => {
            void raiseAlert({
                title: `${plan.symbol} ${hit.label} hit`,
                body: `${hit.label} @ ${hit.price} reached (mark ${hit.hitPrice}). Chart AI is reviewing the plan.`,
                tag: hit.levelId, symbol: plan.symbol,
            });
        });
        return () => { unwatch(); unlevel(); };
    }, []);
    // While a standing alert or a background task runs, closing the window hides August to the
    // tray instead of quitting: a quit would end it without a word.
    // Loaded after the first paint: both pull the replay engine in behind them.
    useEffect(() => {
        let stop: (() => void) | null = null;
        let gone = false;
        void Promise.all([
            import('../services/trade/triggerService'), import('../services/trade/backgroundTasks'),
        ]).then(([{ listTriggers, subscribeTriggers }, { readTasks, subscribeTasks }]) => {
            if (gone) return;
            const tell = (): void => {
                void window.electronAPI?.setKeepRunning?.(listTriggers().some(t => t.condition.kind !== 'before_commit') || readTasks().some(t => t.status === 'running'));
            };
            tell();
            const untrigger = subscribeTriggers(tell);
            const untask = subscribeTasks(tell);
            stop = () => { untrigger(); untask(); };
        });
        return () => { gone = true; stop?.(); };
    }, []);
    // Forced closes can only be heard live, so August listens from the start.
    useEffect(() => {
        let stop: (() => void) | null = null;
        let gone = false;
        void import('../services/market/liquidationStream').then(m => { if (!gone) stop = m.startLiquidationStream(); });
        return () => { gone = true; stop?.(); };
    }, []);
    useEffect(() => subscribeAlerts(({ title, body, symbol }) => {
        toast.info(title, body, symbol ? {
            label: `Show ${symbol}`,
            onClick: () => {
                window.dispatchEvent(new CustomEvent('august:goto-workspace'));
                setActiveSymbol(symbol);
            },
        } : undefined, 0);
    }), [toast]);
}
