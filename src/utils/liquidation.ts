/**
 * How far the price can move against an isolated position before it is liquidated. The trade maths, the trade card and
 * the paper account all use it, so a plan never calls a stop safe that the paper account would not reach.
 * Twin of `isolated_liquidation_move` in `crates/august-core/src/market/trade_math.rs`: change both.
 */

/**
 * Share of the position value that must stay as margin (0.5%). An exchange sets its own for each coin and size, so the
 * real liquidation can be closer.
 */
export const MAINTENANCE_MARGIN_RATE = 0.005;

/** The leverage a position can really have: whole numbers from 1 to 125. */
export const isolatedLeverage = (leverage: number): number => Math.max(1, Math.min(125, Math.floor(leverage)));

/** As a fraction of the entry price. */
export const isolatedLiquidationMove = (leverage: number): number =>
    1 / isolatedLeverage(leverage) - MAINTENANCE_MARGIN_RATE;
