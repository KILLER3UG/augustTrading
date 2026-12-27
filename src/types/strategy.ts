/**
 * The fixed list of strategy families (after "151 Trading Strategies", SSRN 3247865). Models describe the same strategy
 * in many words; with a fixed list the results can be counted together. Families that can't be traded with crypto are
 * left out.
 */

export const STRATEGY_FAMILIES = [
  'trend_following',
  'mean_reversion',
  'breakout',
  'range_fade',
  'pairs_stat_arb',
  'volatility',
  'event_driven',
  'market_neutral',
] as const;

export type StrategyFamily = (typeof STRATEGY_FAMILIES)[number];

const isStrategyFamily = (v: unknown): v is StrategyFamily =>
  typeof v === 'string' && (STRATEGY_FAMILIES as readonly string[]).includes(v);

/** Other names for the families, in small letters with `_`. Free text goes through `classifyStrategyFamily` instead. */
const FAMILY_ALIASES: Record<string, StrategyFamily> = {
  momentum: 'trend_following',
  trend: 'trend_following',
  trendfollowing: 'trend_following',
  trend_following: 'trend_following',
  trend_follower: 'trend_following',
  directional: 'trend_following',
  meanreversion: 'mean_reversion',
  mean_reversion: 'mean_reversion',
  mean_reverter: 'mean_reversion',
  reversion: 'mean_reversion',
  mr: 'mean_reversion',
  contrarian: 'mean_reversion',
  breakout: 'breakout',
  break_out: 'breakout',
  breakout_hunter: 'breakout',
  expansion: 'breakout',
  range_fade: 'range_fade',
  rangefade: 'range_fade',
  range_fader: 'range_fade',
  fade: 'range_fade',
  range_trading: 'range_fade',
  pairs: 'pairs_stat_arb',
  pair: 'pairs_stat_arb',
  stat_arb: 'pairs_stat_arb',
  statistical_arbitrage: 'pairs_stat_arb',
  cointegration: 'pairs_stat_arb',
  spread: 'pairs_stat_arb',
  volatility: 'volatility',
  vol: 'volatility',
  event_driven: 'event_driven',
  event: 'event_driven',
  news: 'event_driven',
  catalyst: 'event_driven',
  market_neutral: 'market_neutral',
  delta_neutral: 'market_neutral',
  neutral_basis: 'market_neutral',
  basis: 'market_neutral',
  carry: 'market_neutral',
  arbitrage: 'market_neutral',
};

/** Normalize free-form family text: trim, lowercase, `_` for separators. */
const normalizeKey = (v: string): string =>
  v.trim().toLowerCase().replace(/[\s\-/]+/g, '_').replace(/[^a-z0-9_]/g, '');

/**
 * The family of a text: its exact name, another name for it, or found by `classify`. Undefined when unclear. Don't
 * replace that with a default, it would spoil the statistics.
 */
export const normalizeStrategyFamily = (
  v: unknown,
  classify?: (text: string) => StrategyFamily | undefined,
): StrategyFamily | undefined => {
  if (typeof v !== 'string') return undefined;
  const key = normalizeKey(v);
  if (!key) return undefined;
  if (isStrategyFamily(key)) return key;
  const aliased = FAMILY_ALIASES[key] ?? FAMILY_ALIASES[key.replace(/_/g, '')];
  if (aliased) return aliased;
  return classify ? classify(v) : undefined;
};
