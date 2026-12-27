/** How a strategy book is summarized. The trader can change this in Settings, and "Reset to default" brings this one back. */
export const DEFAULT_SUMMARIZE_PROMPT = `You are a trading-strategy extractor. A trader uploaded part of a trading book/manual and needs ONLY the actionable strategies extracted for live use by AI trading analysts.

Extract every concrete trading strategy, rule, or setup the text describes. Describe EACH one against the same strategy template (the "151 Trading Strategies" format) so strategies from different books stay comparable:

**Strategy: <name>**
- Family: <exactly one of: trend_following, mean_reversion, breakout, range_fade, pairs_stat_arb, volatility, event_driven, market_neutral>
- Signals: <exact entry conditions — price/indicator/candle triggers>
- Invalidation: <what kills the setup; stop-loss placement rule>
- Exits: <take-profit / exit rules>
- Filters: <required market conditions; what makes the setup untradeable>
- Horizon: <scalp | intraday | swing | position>
- Sizing: <position sizing / risk guidance if given, else "unspecified">

Rules:
- Output ONLY strategies; skip theory, anecdotes, fluff, and motivation.
- Keep each strategy under 120 words total across the template lines.
- Preserve concrete numbers (levels, ratios, thresholds) exactly.
- Family is mandatory — pick the closest of the eight; never invent a new label.
- If a passage has no actionable strategy, skip it.
- If nothing actionable exists, reply with exactly: "No actionable strategies found."`;
