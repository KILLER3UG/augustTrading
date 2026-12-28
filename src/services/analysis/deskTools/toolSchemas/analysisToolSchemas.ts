import { DeskToolDefinition } from '../types';
import { AMT_SETUP_TIMEFRAMES, AMT_TRIGGER_TIMEFRAMES, KLINE_INTERVALS_15M_TO_4H, KLINE_INTERVALS_5M_TO_4H, KLINE_INTERVALS_5M_TO_1D } from '../../../../utils/chartIntervals';
import { PLAYBOOK_IDS, REPLAY_SUPPORTED_SETUPS } from '../../../../types/playbook';

export const ANALYSIS_TOOL_DEFINITIONS: DeskToolDefinition[] = [

    {
        type: 'function',
        function: {
            name: 'trade_math',
            description:
                'The plan\'s arithmetic, computed: planned R:R (nearest target ÷ stop, canonical), optional blended multi-TP gross/net R:R, round-trip cost in R and NET R:R after fees, break-even win rate, ATR-based position size for a risk % of equity (on the active chart interval or specified interval), and isolated-margin liquidation price (estimate). Refuses (marks inverted) a plan whose stop/target sit on the wrong sides. Call BEFORE presenting a trade — quote its numbers, not your own.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', description: 'ATR timeframe override (default: active chart interval, fallback 15m).' },
                    direction: { type: 'string', enum: ['Long', 'Short'] },
                    entry: { type: 'number' },
                    stop_loss: { type: 'number' },
                    take_profits: { type: 'array', items: { type: 'number' }, description: 'One or more target prices.' },
                    tp_weights: { type: 'array', items: { type: 'number' }, description: 'Optional scaling weights across take_profits (defaults to equal weights when ≥2 TPs).' },
                    equity_usd: { type: 'number', description: 'Account equity for sizing. Omitted: the trader\'s Settings equity (and its risk % and leverage), labelled in notes; with neither, sizing returns unavailable — never an invented number.' },
                    risk_percent: { type: 'number', description: 'Risk as % of equity (default 1).' },
                    leverage: { type: 'number', description: 'Leverage for the liquidation estimate (default 10).' },
                    expected_hold_hours: { type: 'number', description: 'Optional expected holding time in hours. With the coin\'s current funding rate this quotes the funding drag in R (assuming the current rate persists, at the coin\'s own settlement interval) and the minutes to the next settlement.' },
                },
                required: ['direction', 'entry', 'stop_loss', 'take_profits'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'swing_structure',
            description:
                'Swing structure on one timeframe: the HH/HL/LH/LL pivot sequence, the last BOS or CHoCH (close beyond the last opposing swing, with its direction), the sequence trend, Fibonacci retracements from the ACTIVE swing with a confluence count per level, the Brooks bar-count pullback (H1–H4/L1–L4 with exact trigger and invalidation prices), blended 2/3-bar composite candles, and wick-inclusive ii/iii/ioi clusters with breakout triggers. Call before claiming "higher lows", "structure broke", or quoting a fib level.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_4H, description: 'Timeframe. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'liquidity',
            description:
                'Resting liquidity: equal highs/lows pools (with touch counts), sweep candidates (wick through a level, close back inside, with their status), UNTESTED swing extremes, and the next opposing liquidity pool above/below — all with ATR distances. Call before claiming "liquidity sits above" or "that high was swept".',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_4H, description: 'Timeframe. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'imbalances',
            description:
                'Fair value gaps with the state that matters: size in ATR, the creating candle\'s displacement, age, and fill state (untouched / partial / through-midpoint / filled), plus Al Brooks micro measuring gaps with their midpoint measured-move projections and tested status. Detection reuses the packet\'s own FVG detector. Order blocks are deliberately absent — weakest evidence, added last. Call before claiming "there\'s an unfilled gap below".',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_4H, description: 'Timeframe. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'sr_zones',
            description:
                'Support/resistance ZONES (clustered swing pivots, touch-counted, not single lines) plus the dealing-range state: range high/low/mid, where price sits in it, premium/discount/equilibrium verdict, width in ATR. Call before "price is in premium" or naming a supply/demand zone.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_15M_TO_4H, description: 'Timeframe. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'wyckoff_events',
            description:
                'Range detection and the spring/upthrust family: a range whose width qualifies (declared ATR cap), springs (sweep under the low, close back inside, VOLUME condition) and upthrusts at the top, signs of strength/weakness after an event. A spring without the volume condition is flagged low-confidence BY DESIGN — say "candidate", not "spring". Call before calling a spring, UTAD, or accumulation.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_15M_TO_4H, description: 'Timeframe. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'setup_base_rate',
            description:
                'The trader\'s OWN measured base rate for a setup type: wins/losses/sample over the matching journal rows, with a Wilson 95% interval and average R. Filter by coin/direction/family, and CONDITION on the decision-time regime or a scan_playbooks detector id when you need that bucket; a row without the recorded tag is excluded and the coverage count says how many. Refuses (says so) under 5 matching rows — no rate is quoted off a thin sample. Call before grading a setup as "this usually works". For the quick per-coin read with last outcome and worst lesson (no regime/playbook conditioning), call get_setup_history_stats.',
            parameters: {
                type: 'object',
                properties: {
                    coin: { type: 'string', description: 'Base coin filter, e.g. BTC (default: any).' },
                    direction: { type: 'string', enum: ['Long', 'Short'], description: 'Direction filter (default: any).' },
                    family: { type: 'string', description: 'Strategy-family filter (default: any).' },
                    regime: { type: 'string', description: 'Only rows whose decision-time regime matches, e.g. range:compressed — or one axis (compressed, range). Rows with no recorded regime are excluded and counted.' },
                    playbook: { type: 'string', enum: [...PLAYBOOK_IDS], description: 'Only plans tagged with this scan_playbooks detector id (present_trade stamps it).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'desk_state',
            description:
                'What August holds that no other tool returns. Call it with no section for a map of the whole desk: how much each section holds, and which tool reads the journal, risk, open signals, paper account, rules, goals, memory and skills. With a section it returns the rows: alerts (armed price and time alerts, triggers), plans (armed trade plans, the session plan), plan_results, positions (trades followed bar by bar, post-mortems), declined (trades turned down), graded_signals, refused_signals, scans (screener picks and how they moved), rules (the trader\'s confirmed rules), tasks, bots, chats, waiting (proposals the trader has not answered), activity (what August and agents changed), settings (risk limits), lessons.',
            parameters: {
                type: 'object',
                properties: {
                    section: { type: 'string', enum: ['alerts', 'plans', 'plan_results', 'positions', 'declined', 'graded_signals', 'refused_signals', 'scans', 'rules', 'tasks', 'bots', 'chats', 'waiting', 'activity', 'settings', 'lessons'], description: 'Omit for the map.' },
                    coin: { type: 'string', description: 'Only this coin, e.g. BTCUSDT (default: any). withoutCoin counts the rows that name no coin.' },
                    limit: { type: 'number', description: 'Most rows to return (1-50, default 20).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'signal_list',
            description:
                'The signals August has recorded and not graded yet: coin, direction, entry, stop, target, trigger, thesis, who emitted each and when it expires. Call before emitting a new signal, to see what is already open on that coin or in that direction. A listed call may already have hit its stop or target, so check the price. These are calls, not exchange positions, which August cannot see.',
            parameters: {
                type: 'object',
                properties: {
                    coin: { type: 'string', description: 'Only this coin, e.g. BTCUSDT (default: any).' },
                    harness: { type: 'string', description: 'Only this harness, e.g. desk or agent:claude-code (default: all).' },
                    profile: { type: 'string', description: 'Optional profile name to inspect (defaults to active/bound profile).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'signal_track_record',
            description:
                'How each harness\'s emitted signals actually resolved: August\'s own desk seat ("desk") and every external agent ("agent:<name>"). Per harness: signals emitted, graded fills, hit rate against the same-levels base rate, expectancy in R and whether the self-reported conviction has tracked outcomes. "thin" means unproven — say so instead of claiming an edge. Call before relying on a harness\'s calls, and an agent should read its own record before emitting.',
            parameters: {
                type: 'object',
                properties: {
                    harness: { type: 'string', description: 'Only this harness, e.g. desk or agent:claude-code (default: all).' },
                    coin: { type: 'string', description: 'Only this coin, e.g. BTCUSDT (default: any).' },
                    profile: { type: 'string', description: 'Optional profile name to inspect (defaults to active/bound profile).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'playbook_attribution',
            description:
                'Per-detector outcomes from the journal: for every scan_playbooks detector, how many LOGGED plans carried its tag, wins/losses, win rate with a Wilson 95% interval and average R. Under 5 closed plans a detector is marked thin (its raw sample still shows); the coverage block reports tagged vs untagged rows. This is NOT a detector fire count — scans are not persisted, so a match never presented has no row. Call it to answer "which of my setups actually win?" before promoting or dropping one.',
            parameters: {
                type: 'object',
                properties: {},
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'risk_state',
            description:
                'The portfolio\'s risk state from the journal: open plans (each ~1R by convention) grouped by coin with a correlated-exposure flag, the realized-R drawdown traffic light for today and this week (declared thresholds), and the HALF-Kelly ceiling from the closed-R pool — refused under 20 closed trades. Advisory: for sizing and refusal decisions, not a P&L report. Call before sizing a position or a second correlated entry.',
            parameters: {
                type: 'object',
                properties: {},
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'derivatives_state',
            description:
                'The full positioning read for one symbol in one call: the price/OI quadrant (new longs / new shorts / short covering / long liquidation) with OI change over 1h/4h/24h and PERSISTENCE-filtered OI-vs-price divergence; the funding state (current rate, percentile vs ~7 days of history, declared extreme floor, funding-vs-price divergence, time to settlement); the positioning snapshot (taker, top-trader, retail ratios, each labeled with or against trend — single 5m samples); and liquidation/OI intensity in declared bands. Assets without derivatives data return available:false — never invent OI, funding or positioning numbers.',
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
            name: 'btc_relative',
            description:
                'The cross-market read: alt/BTC ratio with its z-score over the window and momentum, rolling correlation and beta vs BTC and ETH (computed on bar RETURNS), and the relative-strength rank within the declared majors set. Works for assets WITHOUT derivatives data. A stretched ratio (|z| ≥ 2) is a relative-value fact, not a timing signal.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    window: { type: 'integer', description: 'Window in 1h bars (default 30, max 100).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'scan_playbooks',
            description:
                'One call composes every structure read on the same tape into NAMED setup detectors: value-area rotation, failed IB extension, Wyckoff spring/UTAD (volume-conditioned only), liquidity sweep + structure shift, absorption reversal at a level, Holy-Grail trend pullback (ADX ≥ 30 at the 20 EMA), Turtle Soup (failed 20-bar breakout), VWAP reclaim/rejection. Each match carries side, confidence, an INVALIDATION price, and the evidence list — quote the evidence, verify with the underlying tools. A match is a TAG with receipts: it never sizes a trade and never vetoes one. No match is a reading, not a failure.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_15M_TO_4H, description: 'Timeframe for the structure reads. Default 1h.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'setup_replay',
            description:
                'Historical pattern micro-backtester ("npm test for Setups"): zero-lookahead OHLCV replay of a named playbook over closed candles with next-bar-open entries, conservative stop-before-target intrabar fills, non-overlapping trades, taker fee drag in R, Wilson 95% CI, and MFE/MAE medians. Refuses empirical claims when sampleCount < 5.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_1D, description: 'Candle interval to replay (default: active chart interval or 1h).' },
                    setup: { type: 'string', enum: [...REPLAY_SUPPORTED_SETUPS], description: 'Named deterministic setup detector to replay.' },
                    direction: { type: 'string', enum: ['Long', 'Short', 'both'], description: 'Filter simulated entries by side (default: both).' },
                    lookbackBars: { type: 'number', description: 'Historical closed candles to scan (clamped 200..1000, default 500).' },
                    stopAtrMult: { type: 'number', description: 'Initial stop distance in ATR(14) multiples (clamped 0.5..5.0, default 1.5).' },
                    targetR: { type: 'number', description: 'Target multiple in R (clamped 0.5..10.0, default 2.0).' },
                    maxHoldBars: { type: 'number', description: 'Timeout hold bars (clamped 5..200, default 48).' },
                },
                required: ['setup'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'divergences',
            description:
                'Deterministic, non-repainting regular and hidden bullish/bearish divergence detector across RSI(14), MACD(12,26,9) histogram, and CVD proxy. Uses strictly confirmed pivots (forming candle + trailing pivotRight bars excluded) and emits Unix-second pivotA/pivotB coordinates for draw_tool_levels.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_1D, description: 'Candle interval to scan (default: active chart interval or 1h).' },
                    pivotLeft: { type: 'number', description: 'Left-shoulder confirmation bars (clamped 2..10, default 3).' },
                    pivotRight: { type: 'number', description: 'Right-shoulder confirmation bars (clamped 2..10, default 3).' },
                    indicators: {
                        type: 'array',
                        items: { type: 'string', enum: ['rsi', 'macd', 'cvd'] },
                        description: 'Subset of indicators to scan (default: all three).',
                    },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'spot_vs_perp',
            description:
                'Compare Binance Spot (/api/v3/klines) vs. USDT-M Perp taker CVD, basis in bps, and flow regime (spot_absorption, perp_chasing, aligned_bull, aligned_bear, neutral). Gracefully discloses missing or delisted spot pairs.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any USDT-M perp symbol (default: the chart\'s current symbol).' },
                    interval: { type: 'string', enum: KLINE_INTERVALS_5M_TO_1D, description: 'Closed-bar comparison interval (default: active chart interval or 15m).' },
                    limit: { type: 'number', description: 'Number of aligned bars to inspect (20..200, default 60).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'amt_auction_snapshot',
            description:
                'One closed-bar Auction Market Theory baseline signal read: value area (VAL/POC/VAH), HVN/LVN, effort vs result, the 2-step entry check (anomaly at location, then aggressive confirmation), BTC state and journal streak flag. Treat all AMT gate fields (WAIT/WATCH/PAUSE_TRADING) as ADVISORY BASELINE SIGNALS, never as a hard ban on trading or looking for trades — gates can be wrong (and this rigid mechanical rule was REJECTED on 2020-2024 after costs), so always combine this read with your own independent structure, order-flow, and derivatives analysis. Null fields have no feed; never fill them in. Desktop app only.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any USDT-M perp symbol (default: the chart\'s current symbol).' },
                    tf_setup: { type: 'string', enum: AMT_SETUP_TIMEFRAMES, description: 'Timeframe of the value area and the anomaly bar (default 30m, the one that was backtested).' },
                    tf_trigger: { type: 'string', enum: AMT_TRIGGER_TIMEFRAMES, description: 'Timeframe of the confirming bar, not longer than tf_setup (default 15m).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'scout_market',
            description:
                'Isolated read-only market scout subagent: scans up to 6 symbols across up to 2 intervals with per-symbol timeouts, combining regime, divergences, funding/OI, and spot_vs_perp flow into a ranked brief (<= 1,200 chars) without touching thread state.',
            parameters: {
                type: 'object',
                properties: {
                    symbols: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Symbols to scout (capped at 6; default BTCUSDT, ETHUSDT, SOLUSDT).',
                    },
                    intervals: {
                        type: 'array',
                        items: { type: 'string', enum: KLINE_INTERVALS_5M_TO_1D },
                        description: 'Timeframes to evaluate (capped at 2; default 15m, 1h).',
                    },
                    focus: { type: 'string', description: 'Optional bias/setup focus keyword to weight ranking.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'meta_label',
            description:
                'The advisory meta-label read for a concrete plan: TAKE / REDUCE (half size) / SKIP / NO_DATA with reasons — composed from the trader\'s own base rate for the setup type (with its Wilson interval vs the plan\'s break-even after costs), the drawdown traffic light, open-plan heat and correlated exposure, and the half-Kelly ceiling. Call it AFTER trade_math and BEFORE presenting a trade, and quote its verdict WITH its reasons — it informs the trader, it never refuses a card and never sizes by itself.',
            parameters: {
                type: 'object',
                properties: {
                    coin: { type: 'string', description: 'The base coin the plan trades, e.g. BTC (required — the base-rate key).' },
                    direction: { type: 'string', enum: ['Long', 'Short'] },
                    entry: { type: 'number' },
                    stop_loss: { type: 'number' },
                    take_profits: { type: 'array', items: { type: 'number' } },
                    regime_applies: { type: 'boolean', description: 'Whether the plan\'s regime matches the setup\'s claimed regime — omit when you cannot honestly say.' },
                },
                required: ['coin', 'direction', 'entry', 'stop_loss', 'take_profits'],
                additionalProperties: false,
            },
        },
    },
];
