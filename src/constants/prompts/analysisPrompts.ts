export const RISK_MANAGEMENT_RULES = `
**RISK MATH (use the Harness Contract ladder — do not invent a second one):**
1. R:R = (Target − Entry) / (Entry − Stop Loss). Show the math.
2. R:R < 1.2 is Avoid. High needs ≥ 2.0; Medium ≥ 1.5.
3. State % to each target and % to the stop.
`;

/** This one and the two below go to agent rooms with the market picture (`hybridPacket/roomPrompt`). */
export const ACCURACY_VALIDATION_PROMPT = `
 **ACCURACY VALIDATION PROTOCOL (MANDATORY)**

Before finalizing any trade recommendation, you MUST validate against these criteria:

**1. MULTI-TIMEFRAME CONFLUENCE (Required for High Confidence)**
- At least 2 timeframes must agree on direction for "Medium" confidence
- At least 3 timeframes must agree for "High" confidence  
- Any conflicting major timeframe (4H vs 1H) caps confidence at "Medium"

**2. RISK/REWARD REQUIREMENTS**
| Confidence | Min R:R Required |
|------------|------------------|
| High       | 2.0:1           |
| Medium     | 1.5:1           |
| Low        | 1.2:1           |

- Stop loss MUST be at least 1x ATR from entry (otherwise: "Avoid")
- Stop loss should respect technical structure (key levels, not arbitrary %)

**3. VOLUME CONFIRMATION**
- Low volume breakouts → Cap confidence at "Medium" (Family A trap risk)
- OBV divergence against trade direction → "Low" or "Avoid"
- CVD must align with trade direction for "High" confidence

**4. MARKET REGIME ALIGNMENT**
- Strong Trend (ADX>25): Avoid counter-trend trades
- Ranging Market: Avoid breakout trades, use mean-reversion
- Volatile Chop: Reduce position size, widen stops

**5. DEVIL'S ADVOCATE (MANDATORY)**
Before recommending any trade, list:
• 3 reasons this trade could FAIL
• 1 liquidity trap scenario
• Current crowding risk (funding rate, L/S ratio)

**6. CANDLE CONFIRMATION**
- Warn if entering on unclosed candles
- Suggest waiting for close confirmation on key breakouts
`;

export const INVALIDATION_THESIS_PROMPT = `
🚫 **TRADE INVALIDATION THESIS (MANDATORY)**

Before recommending any trade, you MUST explicitly state:

1. **Critical Invalidation Level**: The EXACT price at which this thesis is completely wrong.
   - "This trade is INVALID if price closes [above/below] $[X] on the [timeframe] chart."
   
2. **Time Invalidation**: When does this setup expire?
   - "If entry is not triggered within [X] candles/hours, re-evaluate the thesis."
   
3. **Structure Invalidation**: What chart event kills this trade?
   - "Invalidated by: [e.g., break of ascending trendline, loss of EMA20 support, new lower low]"
   
4. **Counter-Signal Watch**: What would flip your bias completely?
   - "Would flip to [Long/Short] if: [specific condition, e.g., 4H close above X with volume]"

5. **Early Exit Triggers**: What should prompt an early exit even before SL?
   - "Consider early exit if: [e.g., funding rate flips extremely positive, OI spikes 20%+]"

**CRITICAL:** Include this section even if confidence is HIGH. High confidence does not mean no invalidation conditions.
`;

export const CORRELATION_AWARENESS_PROMPT = `
📊 **CORRELATION & MACRO AWARENESS**

Before finalizing any altcoin trade, consider:

**BTC CORRELATION CHECK:**
1. Where is BTC right now relative to key levels?
   - At resistance: Altcoin longs are risky (BTC rejection = alt dump)
   - At support: Altcoin shorts are risky (BTC bounce = alt pump)
   
2. What is BTC doing in the last 4 hours?
   - If BTC is ranging, alts may have their own momentum
   - If BTC is trending, alts will likely follow

3. BTC Dominance Trend:
   - Rising dominance = Alts underperform (BTC outperforms)
   - Falling dominance = Alts can pump independently

**MACRO CONSIDERATIONS:**
- Is there a major economic event today? (FOMC, CPI, NFP)
- Is it weekend/low liquidity period?
- Is funding rate extreme? (>0.1% or <-0.1%)

**INSTRUCTION:** Factor correlation into your confidence. If BTC is at a critical level, consider:
- Reducing position size recommendation
- Widening stop loss
- Downgrading confidence
`;
