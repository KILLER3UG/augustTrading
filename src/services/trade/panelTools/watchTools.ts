/** Price alerts and timed wake-ups the model sets for this chat. */

import type { DeskToolResult } from '../../analysis/DeskToolsService';
import { phtClock } from '../../../utils/timezone';
import { baseOf, quoteOf } from '../../../utils/symbol';
import * as watchService from '../watchService';
import { parsePriceWatch, parseTimeWake } from '../chartTriggers';
import { ensureNotifyPermission } from '../../infrastructure/notify';
import type { PanelToolRun } from './run';

/** Run `watch_price`, `wake_me` or `cancel_watch`. */
export const runWatchTool = (run: PanelToolRun): DeskToolResult => {
    const { name, args, turn, receipt, drawnPrice, canvasSymbol, crossCanvas } = run;
    if (name === 'watch_price' || name === 'wake_me') {
        const makeId = (): string => `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const nowMs = Date.now();
        // Ask for notification permission now. When the alert fires, hours later, it is too late to ask.
        void ensureNotifyPermission();
        if (name === 'watch_price') {
            const { watch, error } = parsePriceWatch(args, { symbol: turn.symbol, makeId, nowMs });
            if (error || !watch) return receipt(false, `watch_price rejected: ${error ?? 'invalid'}`);
            // The chart's price counts only if the chart shows this coin. Otherwise the service uses its own feed.
            const markHint = !crossCanvas && canvasSymbol === watch.symbol ? drawnPrice : null;
            // Wake the chat that set it.
            watch.sid = turn.sid;
            if (watchService.arm(watch, markHint) === 'refused') {
                // Already true, so an alert would never come. Say so.
                return receipt(false, `watch_price refused: ${watch.symbol} already satisfies "${watch.condition} ${watch.price}" at the live mark, so there is nothing to watch and no alert will ever come. Tell the user that condition is here NOW (read the tape if you need the fresh number), or arm a level the market has not reached.`);
            }
            return receipt(true, `Watch ${watch.id} armed: ${watch.symbol} ${watch.condition} ${watch.price}, expires ${phtClock(watch.expiresAt)} PHT. The harness will wake you with a [HARNESS TRIGGER] the first time it holds — then it lapses. Tell the user you are watching for it.`);
        }
        const { wake, error } = parseTimeWake(args, { symbol: turn.symbol, makeId, nowMs });
        if (error || !wake) return receipt(false, `wake_me rejected: ${error ?? 'invalid'}`);
        wake.sid = turn.sid;
        watchService.arm(wake);
        return receipt(true, `Scheduled wake ${wake.id} at ${phtClock(wake.atMs)} PHT (in ${Math.round((wake.atMs - nowMs) / 60_000)}m). The harness will signal you then to re-check ${wake.symbol}: "${wake.note}".`);
    }
    const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
    let n = 0;
    for (const id of ids) if (watchService.cancel(id)) n += 1;
    if (args.allForSymbol) {
        // Compare full pairs: a watch set as "BTC" is stored as "BTCUSDT".
        const target = String(args.symbol ?? turn.symbol).trim();
        const canon = target ? `${baseOf(target)}${quoteOf(target)}` : '';
        n += watchService.cancelWhere(w => (w.symbol.trim() ? `${baseOf(w.symbol)}${quoteOf(w.symbol)}` : w.symbol) === canon);
    }
    const left = watchService.list().map(w => w.id);
    return receipt(true, n > 0
        ? `Cancelled ${n} watch${n === 1 ? '' : 'es'}. Still armed: ${left.join(', ') || 'none'}.`
        : `Nothing to cancel (ids: ${ids.join(', ') || '—'}). Still armed: ${left.join(', ') || 'none'}.`);
};
