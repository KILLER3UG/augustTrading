import { useEffect } from 'react';
import * as watchService from '../services/trade/watchService';
import * as levelWatch from '../services/trade/levelWatchService';
import { notify } from '../services/infrastructure/notify';

/**
 * The model's watches and the trade-plan level hits subscribe HERE, on the
 * surface that never unmounts — but only for the OS ping: the harness RECORD
 * is queued by the services themselves at the moment the state is deleted or
 * latched, so no trigger's record can depend on any component being mounted
 * (the review's zero-listener class). Lifted out of `App` (O-105) unchanged.
 */
export function useWatchNotifications(): void {
    useEffect(() => {
        const unwatch = watchService.subscribe((fired) => {
            if (fired.expired) return; // a lapse is recorded in the thread; an OS banner for it is noise
            const w = fired.watch;
            const cond = w.kind === 'price'
                ? `${w.symbol} ${w.condition} ${w.price}${fired.price !== null ? ` (now ${fired.price})` : ''}`
                : `${w.symbol} scheduled re-check is due`;
            void notify('Chart AI watch fired', `${cond} — ${w.note}`, { tag: w.id });
        });
        const unlevel = levelWatch.subscribe((hit, plan) => {
            void notify(`${plan.symbol} ${hit.label} hit`, `${hit.label} @ ${hit.price} reached (mark ${hit.hitPrice}). Chart AI is reviewing the plan.`, { tag: hit.levelId });
        });
        return () => { unwatch(); unlevel(); };
    }, []);
}
