import { getActiveUsername } from '../../../../utils/activeUser';
import { CHART_INTERVALS } from '../../../../utils/chartIntervals';
import { CHART_INDICATOR_IDS, CHART_INDICATOR_LABELS, readChartIndicatorSettings, writeChartIndicatorSettings } from '../../../trade/chartIndicatorSettings';
import { getActiveSession, mutate, setActiveSymbol } from '../../../trade/chatStore';
import { normalizeSymbol, verifySymbolAgainstUniverse } from '../../MarketDataService';
import { rejectedResult } from '../toolResults';
import { asString } from '../internal';
import type { DeskToolHandlers } from '../types';

/** Changes to the chart the trader is looking at. */
export const chartControlTools: DeskToolHandlers = {
    async set_chart_timeframe(call) {
        // The chart and both chats read the timeframe from the chat session, so changing it there changes them all.
        const raw = asString(call.arguments.interval).trim();
        if (!raw) return rejectedResult(call, 'set_chart_timeframe rejected: interval is required, e.g. 15m.');
        const known = CHART_INTERVALS as readonly string[];
        if (!known.includes(raw)) {
            return rejectedResult(call, `set_chart_timeframe rejected: "${raw}" is not a timeframe this chart draws. Choose one of: ${known.join(', ')}.`);
        }
        const session = getActiveSession();
        if (!session) {
            return rejectedResult(call, 'set_chart_timeframe rejected: no active chat session carries the chart.');
        }
        const before = asString(session.interval) || '15m';
        if (before === raw) {
            return { content: `CHART TIMEFRAME ALREADY ${raw}. Nothing changed. The chart is on ${raw} now; no order was placed and no journal row was written.` };
        }
        mutate(session.id, s => ({ ...s, interval: raw }));
        const content = [
            `CHART TIMEFRAME: ${before} -> ${raw}.`,
            `The chart redraws at ${raw} and the trader sees it. Your own reads follow the chart — pass interval=${raw} when a market tool takes one, and say the frame you are reading on.`,
            'No order was placed, no journal row was written and no analysis was run.',
        ].join(' ');
        return { content };
    },

    async toggle_chart_study(call) {
        // The same switch as the trader's own menu. The chart follows the stored setting and redraws itself.
        const id = asString(call.arguments.id).trim();
        const enabled = call.arguments.enabled;
        const knownIds = CHART_INDICATOR_IDS as readonly string[];
        if (!knownIds.includes(id)) {
            return rejectedResult(call, `toggle_chart_study rejected: "${id}" is not a study this chart can draw. Choose one of: ${knownIds.join(', ')}.`);
        }
        if (typeof enabled !== 'boolean') {
            return rejectedResult(call, 'toggle_chart_study rejected: enabled must be true or false.');
        }
        const user = getActiveUsername() || 'default';
        const current = readChartIndicatorSettings(user);
        if (current.visible[id as keyof typeof current.visible] === enabled) {
            const state = enabled ? 'already on' : 'already off';
            return { content: `${CHART_INDICATOR_LABELS[id as keyof typeof CHART_INDICATOR_LABELS]} is ${state}. Nothing changed.` };
        }
        const next = { visible: { ...current.visible, [id]: enabled } };
        writeChartIndicatorSettings(user, next);
        const content = [
            `${CHART_INDICATOR_LABELS[id as keyof typeof CHART_INDICATOR_LABELS]} ${enabled ? 'ON' : 'OFF'} on the chart.`,
            enabled
                ? 'Its series compute from the shared series module, so the line and the values you read are the same numbers. Read it with get_chart_studies when you need them.'
                : 'Its series are cleared, so a later on starts a fresh read rather than reviving a stale value. This changed what is DRAWN, not any price.',
            'No order was placed and no journal row was written.',
        ].join(' ');
        return { content };
    },

    async switch_chart_symbol(call, _context, fallback) {
        // The chart, both chats and the coin label all read this one stored coin.
        const raw = asString(call.arguments.symbol);
        if (!raw) {
            return rejectedResult(call, 'switch_chart_symbol rejected: symbol is required, e.g. ETHUSDT.');
        }
        const next = normalizeSymbol(raw);
        if (!/^[A-Z0-9]{2,20}USDT$/.test(next)) {
            return rejectedResult(call, `switch_chart_symbol rejected: "${raw}" is not a USDT perpetual symbol. This desk charts USDT perps only; call run_screener for the live universe.`);
        }
        // An unknown coin is refused when the exchange answers. When it doesn't, switch anyway and say that the coin was
        // not checked.
        let verification = 'NOT VERIFIED — the exchange universe feed did not answer';
        const universeVerdict = await verifySymbolAgainstUniverse(next);
        if (universeVerdict === 'unknown-symbol') {
            return rejectedResult(call, `switch_chart_symbol rejected: ${next} is not a TRADING USDT perpetual in the live universe. Call run_screener or find_best_setups for real symbols.`);
        }
        if (universeVerdict === 'verified') verification = 'verified against the live USDT-perp universe';
        if (!getActiveSession()) {
            return rejectedResult(call, 'switch_chart_symbol rejected: no active chat session carries the instrument.');
        }
        const before = setActiveSymbol(next) ?? fallback;
        const content = [
            `CHART SYMBOL SWITCHED: ${before} -> ${next} (${verification}).`,
            'The Analyze chart, the Agents composer and the shell instrument label all read this shared session, so they now show the new coin.',
            `This turn's DEFAULT symbol is still ${fallback}: pass symbol=${next} explicitly to every market tool you call from here.`,
            'No order was placed, no journal row was written and no analysis was run. Call get_market_packet with that symbol before stating any price or level.',
        ].join(' ');
        return { content };
    },
};
