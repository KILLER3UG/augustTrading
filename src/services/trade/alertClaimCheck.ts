/**
 * alertClaimCheck — runs `alertClaim` for one desk turn against the alerts
 * August is really watching: `watch_price` levels and price-cross triggers.
 */
import { alertClaimNotice, type ArmedAlert } from './alertClaim';
import * as watchService from './watchService';
import type { WatchFired, WatchItem } from './chartTriggers';

/** An alert that fires wakes a turn that then talks about it, and by then the
 *  service has dropped it. Remembered this long, so that answer stays honest. */
const FIRED_MEMORY_MS = 30 * 60_000;
const fired = new Map<string, { alert: ArmedAlert; at: number }>();
const alertOf = (w: WatchItem): ArmedAlert | null =>
    (w.kind === 'price' ? { symbol: w.symbol, side: w.condition, price: w.price } : null);
const rememberFired = ({ watch }: WatchFired): void => {
    const alert = alertOf(watch);
    if (alert) fired.set(watch.id, { alert, at: Date.now() });
};
watchService.subscribe(rememberFired);

const triggerAlerts = async (): Promise<ArmedAlert[]> =>
    (await import('./triggerService')).listTriggers().flatMap(({ condition: c }) =>
        (c.kind === 'price_cross' ? [{ symbol: c.symbol, side: c.side, price: c.level }] : []));

/** Create when the turn starts and call `look` at each tool call: an alert that
 *  fires or lapses DURING the turn was real when the answer named it. */
export const startAlertClaimCheck = (): {
    look: () => void;
    settle: (turn: { answer: string; interrupted: boolean }) => Promise<string | null>;
} => {
    watchService.subscribe(rememberFired); // the same listener: a no-op unless it was dropped
    for (const [id, f] of fired) if (Date.now() - f.at > FIRED_MEMORY_MS) fired.delete(id);
    const seen = new Map<string, ArmedAlert>([...fired].map(([id, f]) => [id, f.alert]));
    const look = (): void => {
        for (const w of watchService.list()) {
            const alert = alertOf(w);
            if (alert) seen.set(w.id, alert);
        }
    };
    look();
    return {
        look,
        settle: async turn => {
            // The answer is saved after this: a failed check costs the notice,
            // never the reply.
            try {
                look();
                return alertClaimNotice({ ...turn, alerts: [...seen.values(), ...[...fired.values()].map(f => f.alert), ...await triggerAlerts()] });
            } catch {
                return null;
            }
        },
    };
};
