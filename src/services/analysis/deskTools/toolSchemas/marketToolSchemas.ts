import { DeskToolDefinition } from '../types';
import { KLINE_INTERVALS_5M_TO_1H, KLINE_INTERVALS_15M_TO_4H, KLINE_INTERVALS_15M_TO_1D, KLINE_INTERVALS_5M_TO_1D } from '../../../../utils/chartIntervals';

export const MARKET_TOOL_DEFINITIONS: DeskToolDefinition[] = [

    {
        type: 'function',
        function: {
            name: 'get_derivatives',
            description:
                'Live perpetual derivatives: funding rate, open interest, long/short ratios, taker buy/sell. Funding is a decimal fraction (0.0001 = 0.01%); openInterest is contracts and openInterestValue is USDT — quote the VALUE when you mean dollars. Use before sizing or calling crowded trades. Works for ANY symbol — scan another coin without the user switching charts.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_order_book',
            description:
                'Order-book depth: bid/ask walls and liquidity imbalance near price, plus the top-5 microstructure read (microprice = size-weighted mid, five-level depth imbalance) — LIVE-ONLY by nature, no historical depth, never a training feature. A REST snapshot cached up to ~5s (check `checkedAt`) -- recent liquidity, not a live stream, so never treat a wall as unmoved. Pass notional_usd to walk the L2 ladder for that size: expected VWAP fill, slippage bps and the worst level touched (refused when the book cannot absorb the size or the snapshot is stale). Use for entry/stop placement, sweep risk and sizing sanity. Works for ANY symbol — scan another coin without the user switching charts.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    notional_usd: { type: 'number', description: 'Optional USD order size to price against the L2 ladder (slippage/impact estimate). Buys walk the asks, sells the bids.' },
                    side: { type: 'string', enum: ['buy', 'sell'], description: 'Which side the order hits (default buy).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_liquidations',
            description:
                'Recent forced liquidations for the symbol. Use to judge cascade risk / stop hunts. Works for ANY symbol — scan another coin without the user switching charts.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_btc_context',
            description:
                'BTC dominance, dominance trend, and whether BTC sits on a major level. Required before trading alts. For BTC and ETH the response also carries the options context: Deribit\'s DVOL implied-volatility index vs the tape\'s realized volatility (the volatility risk premium) — refused cleanly for every other symbol and never blocking the dominance read.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Alt symbol being traded, e.g. SOLUSDT (default: the current chart symbol; BTC itself returns dominance only).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_market_packet',
            description:
                'Pull the FULL hybrid-intelligence packet for a symbol in one call: live price + 24h, code-calculated indicators across 15m/1h/4h/1d, regime + confluence, funding + derivatives sentiment, open interest, long/short + taker ratios, liquidation pressure, order-book walls, session, VWAP, Ichimoku, momentum, key levels, detected patterns and liquidity sweeps. Call it when you need everything the harness knows about a market at once instead of separate lookups.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Symbol to pull the packet for (default: the current chart symbol).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_all_timeframes',
            description:
                'The COMPLETE market compendium in one call — fetches 5m/15m/1h/4h/1d in parallel plus live microstructure (order book, funding, OI, liquidations). Returns compact per-timeframe digests (structure, EMA20/50, RSI14, MACD, ATR14, formations) with checkedAt & data_quality metadata; pass include_candles:true only if you need the raw last-8 OHLCV rows.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Symbol to pull (default: the current chart symbol).' },
                    include_candles: { type: 'boolean', description: 'Include raw last-8 OHLCV rows per timeframe (default false for compact digest).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_chart_view',
            description:
                'See everything displayed on the Trade chart RIGHT NOW: revision hash, price scale mode (linear/log), timeframe, live mark, forming & last closed candle, ATR14, active study readings, visible range, verdict levels, condensed order book walls, and evaluated User vs AI #D1..#Dn drawings (with exact projected prices, ATR distance, touches, and concrete fib prices). Pass if_revision from the Tier 0 manifest to short-circuit cleanly when unchanged (still returns fresh liveMark + formingCandle). Pass include_candles:true to fetch 60 raw OHLCV bars.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Override symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', description: 'Override timeframe, e.g. 15m or 1d (default: the chart\'s current interval).' },
                    if_revision: { type: 'string', description: 'Optional chartRevision from Tier 0 manifest; if unchanged on the active chart, returns { unchanged: true, revision, liveMark, formingCandle, checkedAt }.' },
                    include_candles: { type: 'boolean', description: 'Set true to fetch 60 raw OHLCV bars from the exchange instead of the compact live canvas view.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_chart_studies',
            description:
                'Read the VALUES ON THE CHART\'S LINES for a symbol: EMA(20)/EMA(200), Bollinger (mid/UB/LB), RSI(6)/(14)/(24), MACD/DIF/DEA, TSI + signal, ATR(14), session VWAP, CVD, the volume profile (POC/VAH/VAL), the session levels and the swing structure with its last BOS/CHoCH. These are the same numbers the trader sees drawn on the chart — computed from the same module and desk cores, never a second implementation. Call it when a study is on screen and you need its current reading.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Symbol to read (default: the chart\'s current symbol).' },
                    interval: { type: 'string', description: 'Timeframe, e.g. 15m or 1d (default: the chart\'s current interval).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_key_levels',
            description:
                'Compute the key levels for one symbol/timeframe in one call: nearest support and resistance (with source, strength and how many of the last bars actually tested each), daily pivots, Fibonacci, psychological round numbers and session VWAP — plus the session_levels frame: previous day/week/month high/low, today\'s and yesterday\'s session highs/lows (Asia/London/NY), round numbers, each with its ATR distance and touch count. The result includes a ready-to-publish `key-levels` fenced block — copy it verbatim at the end of your answer so the app renders the Key Levels card the user can toggle onto the chart (the R/S/VWAP ladder only; quote session_levels rows in prose, not in the fence). Call this whenever the question is "key levels", "where are the levels", or before naming prices the user may want drawn.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    interval: {
                        type: 'string',
                        enum: KLINE_INTERVALS_5M_TO_1D,
                        description: 'Timeframe the levels are computed from. Defaults to the chart interval, else 1h.',
                    },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'volume_profile',
            description:
                'Volume profile over one anchor window: POC, 70% value area (VAH/VAL), high/low-volume nodes, developing POC with migration direction, and where price sits vs value (inside/above/below) with ATR distances. Call before quoting a POC, a value area, or "price is above/below value" — never state a POC you did not read from this tool or the packet.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    anchor: {
                        type: 'string',
                        enum: ['session', 'day', 'week', 'visible', 'swing', 'custom'],
                        description: 'session = the current UTC day so far; day = the previous completed UTC day; week = the current UTC week; visible = the last 300 bars; swing = since the last major swing high; custom = from customTime.',
                    },
                    bins: { type: 'integer', description: 'Price bins (default 48, max 200).' },
                    custom_time: { type: 'integer', description: 'Anchor start as ms epoch — REQUIRED when anchor is "custom".' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'naked_pocs',
            description:
                'Prior sessions\' POCs that price has NOT revisited since ("naked" levels the auction often returns to). Each carries its ATR distance and side. Call before naming an untested level from memory.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    granularity: { type: 'string', enum: ['day', 'week'], description: 'Session size. Default day.' },
                    lookback: { type: 'integer', description: 'How many prior sessions to scan (default 5, max 20).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'vwap',
            description:
                'VWAP with volume-weighted ±1σ/±2σ bands, from an anchor: session open (UTC day), the last swing high/low, or a custom time. Reports which side of VWAP price closed on, bars since the last cross, and whether anchored participants are in profit or underwater (an ESTIMATE — candle aggregates, not positions).',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    anchor: {
                        type: 'string',
                        enum: ['session_open', 'swing_high', 'swing_low', 'custom'],
                        description: 'session_open = the UTC day open. Default session_open.',
                    },
                    custom_time: { type: 'integer', description: 'Anchor start as ms epoch — REQUIRED when anchor is "custom".' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'order_flow',
            description:
                'Candle-level order flow over a window: CVD, window net delta, buy/sell volume split, price-vs-CVD divergence, absorption/exhaustion events, SPOT-vs-PERP CVD divergence (aligned closed bars, classified spot_led / perp_chase / aligned / absorption_risk — refused when the spot market is missing or the bars do not align) and a VPIN toxicity read with its percentile (refused under 20 volume buckets). EVERY delta number here is an ESTIMATE from taker-buy volume per candle, not footprint. Call before claiming "buyers are absorbing" or "delta is diverging".',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_1H, description: 'Candle interval. Default 15m.' },
                    window: { type: 'integer', description: 'Bars in the divergence/delta window (default 20, max 60).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'effort_vs_result',
            description:
                'Wyckoff effort-vs-result read: each recent bar\'s volume vs its same-time-of-day average (rvol) against the spread it produced (ATR units) — drive, no-result (churn), effortless movement, climax — plus the volume-price correlation and any divergence. Call before claiming climax, absorption or "big volume did nothing".',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_15M_TO_4H, description: 'Bar interval. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'auction_state',
            description:
                'Today\'s auction structure: initial balance (00:00–01:00 UTC) width vs the last 10 days, open type (drive / test-drive / rejection-reverse / balanced), developing day type (trend / normal / neutral…), failed IB extensions, poor highs/lows, and the value-area rotation setup vs yesterday\'s value. Session convention is the UTC day. Call before describing "today is a trend day" or an initial-balance breakout.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_regime',
            description:
                'The market\'s regime on one timeframe as a STATE: trend/range/neutral (ADX + efficiency ratio, with a real neutral band and bars-in-state dwell) and separately compressed/normal/high volatility (ATR + Bollinger-bandwidth percentiles). Also carries the quant pack: Yang-Zhang volatility with its percentile (refused under 90 closed bars), BB-in-KC squeeze, NR7, ±1σ expected move, Hurst + Lo–MacKinlay variance ratios + trend-scanning t-stats (refused under 100 closed bars), and the Brooks bar-geometry flags (barbwire chop, reversal-overlap trap, EMA20 gap-bar streak, climax bar). Tag your decision with the returned regime_id. Call before any read whose meaning depends on regime — a breakout in compression and a breakout in a trend are different facts.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_15M_TO_1D, description: 'Timeframe. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
];
