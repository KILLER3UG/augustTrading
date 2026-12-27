/**
 * Finds the strategy family of a free text by its words, for old trades and models that don't use the fixed list.
 * Undefined when no word fits. Never throws.
 */

import { StrategyFamily, STRATEGY_FAMILIES } from '../types/strategy';

/** The words of each family. When two families have the same score, the one earlier in STRATEGY_FAMILIES wins. */
const FAMILY_KEYWORDS: Record<StrategyFamily, string[]> = {
  trend_following: [
    'trend', 'momentum', 'continuation', 'pullback', 'higher high', 'higher low',
    'lower low', 'ema cross', 'moving average', 'ride the', 'with the trend',
    'golden cross', 'death cross', 'adx', 'trendline', 'structure bias',
  ],
  mean_reversion: [
    'mean reversion', 'reversion', 'oversold', 'overbought', 'snap back',
    'rubber band', 'stretch', 'extended', 'vwap', 'bollinger', 'z score',
    'deviation from mean', 'retrace', 'reversion to', 'counter trend',
    'countertrend', 'against the trend',
  ],
  breakout: [
    'breakout', 'break out', 'break of structure', 'bos', 'range high',
    'range low', 'level break', 'breaks above', 'breaks below', 'fakeout',
    'sweep', 'liquidity grab', 'expansion break',
  ],
  range_fade: [
    'fade', 'chop', 'sell the rip', 'buy the dip', 'boundary',
    'resistance sell', 'support buy', 'oscillat', 'no trend', 'sideways',
    'range trading', 'range top', 'range bottom', 'within range', 'trading range',
  ],
  pairs_stat_arb: [
    'pair', 'spread', 'cointegration', 'relative value', 'relative strength',
    'stat arb', 'ratio trade', 'eth btc ratio', 'divergence between',
  ],
  volatility: [
    'volatility', 'vol squeeze', 'squeeze', 'implied vol', 'iv rank',
    'straddle', 'strangle', 'vol expansion', 'vol regime', 'atr expansion',
  ],
  event_driven: [
    'news', 'event', 'listing', 'halving', 'etf approval', 'liquidation cascade',
    'unlock', 'sell the news', 'catalyst', 'funding round', 'upgrade', 'fork',
  ],
  market_neutral: [
    'market neutral', 'delta neutral', 'basis', 'funding rate', 'carry',
    'hedge', 'hedged', 'perp spot', 'cash and carry', 'arbitrage',
  ],
};

const normalizeText = (text: string): string =>
  ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;

/** The family with the best score. Longer phrases count more. */
export const classifyStrategyFamily = (text: string | undefined | null): StrategyFamily | undefined => {
  if (!text || typeof text !== 'string') return undefined;
  const hay = normalizeText(text);
  if (hay.trim().length === 0) return undefined;
  let best: StrategyFamily | undefined;
  let bestScore = 0;
  for (const family of STRATEGY_FAMILIES) {
    let score = 0;
    for (const kw of FAMILY_KEYWORDS[family]) {
      const needle = ` ${kw.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
      // With spaces around, so that "range" isn't found in "exchange". Each word counts once.
      if (hay.includes(needle)) score += kw.includes(' ') ? 2 : 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = family;
    }
  }
  return best;
};
