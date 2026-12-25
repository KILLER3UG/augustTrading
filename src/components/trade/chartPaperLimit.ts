/** The paper order behind the chart menu's "Stage Paper Limit": one ATR to the
 *  stop, two to the target, at the trader's own risk per trade. */
import { paperFreeMargin, type PaperOrderInput, type PaperReceipt } from '../../services/paper/paperCore';
import { getPaperAccount, submitPaperOrder, type SubmitPaperOrderDeps } from '../../services/paper/PaperBrokerService';
import { fmtChartPrice } from '../../utils/axisPriceFormat';

export const chartPaperLimit = (
    symbol: string,
    price: number,
    side: 'long' | 'short',
    atr: number | null,
    sizing: { riskPercent: number; leverage: number },
): PaperOrderInput => {
    const riskDist = atr && atr > 0 ? atr : Math.max(price * 0.01, 1e-6);
    const away = side === 'long' ? 1 : -1;
    return {
        action: 'open_limit',
        symbol,
        side,
        risk_pct: sizing.riskPercent,
        leverage: sizing.leverage,
        entry_price: price,
        stop_loss: Math.max(1e-8, price - away * riskDist),
        take_profits: [Math.max(1e-8, price + away * riskDist * 2)],
        thesis: `Chart limit ${side} @ $${fmtChartPrice(price)}`,
        notes: { strategy: 'Limit placed on the chart' },
    };
};

/** A very tight stop needs a bigger position than the account can carry at this
 *  leverage. Then the order goes in at the size it can carry, which risks less
 *  than asked, and `cut` says so. Never more risk, never another stop. */
export const placeChartPaperLimit = async (
    order: PaperOrderInput,
    deps: SubmitPaperOrderDeps = {},
): Promise<{ receipt: PaperReceipt; cut: string }> => {
    const asked = await submitPaperOrder(order, deps);
    const { entry_price: entry, stop_loss: stop, leverage = 1 } = order;
    if (asked.ok || asked.error !== 'margin_insufficient' || !entry || !stop) return { receipt: asked, cut: '' };
    const notional = paperFreeMargin(await getPaperAccount(deps.username)) * leverage;
    if (!(notional > 0)) return { receipt: asked, cut: '' };
    const receipt = await submitPaperOrder({ ...order, risk_pct: undefined, notional_usd: notional }, deps);
    const risk = notional * Math.abs(entry - stop) / entry;
    return { receipt, cut: receipt.ok ? ` · smaller size: this tight a stop risks only $${risk.toFixed(2)}` : '' };
};
