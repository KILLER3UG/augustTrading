import { useEffect } from 'react';
import * as watchService from '../services/trade/watchService';
import * as levelWatch from '../services/trade/levelWatchService';
import { raiseAlert, subscribeAlerts } from '../services/infrastructure/alertService';
import { setActiveSymbol } from '../services/trade/chatStore';
import type { useToastActions } from '../components/shared/Toast';

/**
 * Shows alerts in the window, for watched prices, plan levels, rules and scans. It is always mounted. The services
 * themselves tell the model, so nothing is lost if this isn't.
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
    // While an alert or a background task runs, closing the window only hides August in the tray. Loaded after the
    // start, because it brings a lot with it.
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
