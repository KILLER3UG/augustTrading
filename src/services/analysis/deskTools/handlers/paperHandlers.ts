import { recentTradesForAgent } from '../../../journal/tradeRecords';
import { getPaperAccount, paperAccountSnapshot, submitPaperOrder } from '../../../paper/PaperBrokerService';
import type { PaperOrderAction, PaperReceipt } from '../../../paper/paperCore';
import { notesFromTool, undocumentedOrder } from '../../../paper/paperNotes';
import { coerceToolArguments, formatTypedRepairRejection, recordCoercionAudit } from '../../toolArgCoercionCore';
import { paperAccountContent, paperOrderContent } from '../paperToolContent';
import { rejectedResult } from '../toolResults';
import type { DeskToolContext, DeskToolHandlers } from '../types';
import { resolveExistingTargetProfile } from './targetProfile';

/** Paper trading: reading the simulated account, and orders in it. No real order is ever sent from here. */

type PaperOrderInput = Parameters<typeof submitPaperOrder>[0];

/** The order as the paper broker expects it. Arguments of the wrong type are left out, and the broker then refuses. */
const paperOrderFrom = (args: Record<string, unknown>, context: DeskToolContext): PaperOrderInput => {
    const text = (key: string) => typeof args[key] === 'string' ? { [key]: args[key] } : {};
    const number = (key: string) => typeof args[key] === 'number' ? { [key]: args[key] } : {};
    const namedSkill = [args.skill_slug, args.skillSlug].find((slug): slug is string => typeof slug === 'string')?.trim();
    const skill = namedSkill || context.skillSlugsRead?.at(-1);
    return {
        action: args.action as PaperOrderAction,
        ...notesFromTool(args, context.sessionId),
        ...text('symbol'),
        ...(args.side === 'long' || args.side === 'short' ? { side: args.side } : {}),
        ...number('risk_pct'),
        ...number('notional_usd'),
        ...number('leverage'),
        ...number('entry_price'),
        ...number('stop_loss'),
        ...(Array.isArray(args.take_profits)
            ? { take_profits: args.take_profits.filter((tp): tp is number => typeof tp === 'number') }
            : {}),
        ...text('position_id'),
        ...text('order_id'),
        ...number('close_pct'),
        ...(skill ? { skill_slug: skill } : {}),
        ...text('thesis'),
        ...(args.override_gates === true ? { override_gates: true } : {}),
    };
};

/** Refusals that no other argument would change. */
const NOT_THE_ORDERS_FAULT: ReadonlySet<string | undefined> = new Set(['paper_mode_disabled', 'quote_unavailable']);

const ADJUST_HINT = 'Adjust the offending parameter to respect bracket geometry and configured risk/leverage caps, or report the refusal plainly.';
const OVERRIDE_HINT = 'This pre-trade hook is a baseline advisory signal. If your own independent market analysis justifies the trade, re-submit with override_gates: true and document your rationale in thesis; otherwise adjust size/symbol.';

/** The argument that the refusal is about, as far as its text tells. */
const refusedField = ({ error, reason }: Pick<PaperReceipt, 'error' | 'reason'>): string | undefined => {
    if (error === 'unknown_action') return 'action';
    if (error === 'unknown_symbol') return 'symbol';
    const text = `${error ?? ''} ${reason ?? ''}`;
    if (/stop|target|invert|plan_refused/i.test(text)) return 'stop_loss/take_profits';
    if (/risk|leverage|heat|drawdown/i.test(text)) return 'risk_pct/leverage';
    return undefined;
};

export const paperTools: DeskToolHandlers = {
    async paper_account(call, context) {
        const target = await resolveExistingTargetProfile(call.arguments.profile, context.profileUsername);
        if (!target.ok) return rejectedResult(call, `paper_account rejected: ${target.error}`);
        const markPrices: Record<string, number> = {};
        if (typeof context.defaultSymbol === 'string' && typeof context.liveMarkPrice === 'number'
            && Number.isFinite(context.liveMarkPrice)) {
            markPrices[context.defaultSymbol] = context.liveMarkPrice;
        }
        const view = await paperAccountSnapshot(target.username, markPrices, Date.now());
        const account = paperAccountContent(view, recentTradesForAgent(await getPaperAccount(target.username)));
        return { content: JSON.stringify({ profile: target.username, ...JSON.parse(account) as object }) };
    },

    async paper_order(call, context) {
        const target = await resolveExistingTargetProfile(call.arguments.profile, context.profileUsername);
        if (!target.ok) return rejectedResult(call, `paper_order rejected: ${target.error}`);
        const { args, coercions } = coerceToolArguments('paper_order', call.arguments ?? {});
        recordCoercionAudit('paper_order', coercions);

        const receipt = undocumentedOrder(args) ?? await submitPaperOrder(paperOrderFrom(args, context), { username: target.username });
        const shown = { profile: target.username, ...receipt, account: undefined };
        if (receipt.ok || NOT_THE_ORDERS_FAULT.has(receipt.error)) return { content: paperOrderContent(shown) };

        const repair = JSON.parse(formatTypedRepairRejection({
            tool: 'paper_order',
            errorCode: receipt.error ?? 'order_rejected',
            field: refusedField(receipt),
            expectedConstraint: receipt.reason ?? 'order must satisfy paper broker bracket and risk limits',
            repairHint: receipt.error === 'pre_trade_hook_blocked' ? OVERRIDE_HINT : ADJUST_HINT,
            autoRepairRemaining: 1,
            message: `paper_order rejected: ${receipt.reason ?? receipt.error ?? 'order refused'}`,
        })) as object;
        return rejectedResult(call, JSON.stringify({ ...shown, ...repair }, null, 2));
    },
};
