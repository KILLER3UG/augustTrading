/**
 * "Stage Paper Limit" in the chart's menu: a paper order with one ATR to the stop, two to the target, and the trader's
 * usual risk.
 */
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
    };
};

/**
 * With a very near stop the position could be too large for the account. Then it is made smaller, which risks less, and
 * `cut` says so. The stop stays.
 */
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
