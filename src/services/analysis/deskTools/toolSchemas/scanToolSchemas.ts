import { DeskToolDefinition } from '../types';
import { SCORE_FORMULA } from '../../../trade/bestSetups';

export const SCAN_TOOL_DEFINITIONS: DeskToolDefinition[] = [

    {
        type: 'function',
        function: {
            name: 'ask_user_input',
            description:
                'STOP and ask the trader 1-3 short questions with tappable options, then continue with their answer. The turn suspends — nothing runs while it waits (up to ~4 minutes), and the trader can cancel. Use it when a decision is genuinely theirs and a wrong guess would change the analysis: which account or size, whether a risk level is acceptable, which of two setups they mean. Do NOT use it to stall, to confirm what you were already told, or for anything you could look up with another tool.',
            parameters: {
                type: 'object',
                properties: {
                    questions: {
                        type: 'array',
                        description: '1-3 questions, each with its own id.',
                        items: {
                            type: 'object',
                            properties: {
                                id: { type: 'string', description: 'Stable id, e.g. q1.' },
                                question: { type: 'string', description: 'One short sentence, trader-facing.' },
                                options: {
                                    type: 'array',
                                    description: '2-4 tappable answers.',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            id: { type: 'string' },
                                            label: { type: 'string', description: 'What the trader reads on the button.' },
                                        },
                                        required: ['id', 'label'],
                                    },
                                },
                                allowText: { type: 'boolean', description: 'Also accept free text (implied when there are no options).' },
                            },
                            required: ['id', 'question'],
                        },
                    },
                },
                required: ['questions'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'recall',
            description:
                'Search your own trading notebook - lessons learned, skill procedures, and similar past trades for a setup. Use when you suspect prior experience with this coin/setup or need your own loss history before arguing a stance.',
            parameters: {
                type: 'object',
                properties: {
                    topic: {
                        type: 'string',
                        description: 'Setup topic, e.g. "BTC long", "ETH short liquidity sweep".',
                    },
                },
                required: ['topic'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'memory_search_sessions',
            description:
                'Full-text search over your PAST SESSIONS — the things that were actually said and concluded here. Use it when a fact you need was discussed rather than stored: "what did we decide about BTC shorts last week", "where did I explain my scaling rule". Searches every stored message in every conversation on every platform; results carry the session title, date and a short excerpt. Use memory_read instead when you want a durable FACT rather than the conversation it came from.',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'What to look for, e.g. "BTC short fakeout", "funding squeeze ETH", "range high rejection".',
                    },
                    limit: { type: 'number', description: 'Max excerpts (default 8, max 30).' },
                    since: { type: 'string', description: 'Only sessions on or after this date (ISO, e.g. "2026-11-01").' },
                    until: { type: 'string', description: 'Only sessions on or before this date (ISO).' },
                },
                required: ['query'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'recall_chat',
            description:
                'Search your past analysis sessions - prior debates, verdicts, and reasoning stored in this app. Use when the current setup resembles something discussed before ("we debated BTC shorts last week") or when prior conclusions could inform your stance. Returns matched excerpts with session titles and dates.',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'What to look for, e.g. "BTC short fakeout", "funding squeeze ETH", "range high rejection".',
                    },
                },
                required: ['query'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'scan_setups',
            description:
                'Run the strategy-book setup scanner against live candles: range breakouts/fades, pin bars, inside-bar resolutions, gap classes '
                + '(breakaway/runaway/exhaustion, filled or not), RSI divergences, Bollinger band plays, trend-pullback second entries and failed '
                + 'breakouts — each LIVE setup comes back with its evidence and the library skills that speak to it. Call this when the user asks '
                + 'whether anything is setting up, or before deciding a trade direction, so your read is grounded in what the tape actually shows. Works for ANY symbol — scan another coin without the user switching charts.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    interval: { type: 'string', description: 'Timeframe, e.g. 15m (default: the chart\'s current interval).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'scan_confluence',
            description: 'Composite watchlist scan (ONE call, ONE turn): for up to 8 symbols x 3 timeframes, fetch live candles and return a RANKED multi-timeframe confluence summary (trend-bias agreement + code-detected setups). Use it when the trader asks to scan a watchlist, compare coins, or find what agrees across timeframes — instead of N separate get_market_packet calls. Results are ranked best-first; raw per-pair detail spills to the tool artifact store. When NOT to use: a single-symbol deep-dive (use get_market_packet / scan_setups), or a repeat scan this turn (the ranked rows are already above).',
            parameters: {
                type: 'object',
                properties: {
                    symbols: { type: 'array', items: { type: 'string' }, description: 'Perp symbols to scan, e.g. ["BTCUSDT","ETHUSDT","SOLUSDT"] (1-8; extra entries are dropped).' },
                    timeframes: { type: 'array', items: { type: 'string' }, description: 'Timeframes to agree on, e.g. ["15m","1h","4h"] (1-3; default: the chart interval).' },
                },
                required: ['symbols'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'project_future_price',
            description:
                'Show POSSIBLE future price paths for a coin: a deterministic ATR cone (base / bull / bear) projected from the recent candles over the next N bars, with the trend read and per-bar drift. Use when the user asks where price could go, what the upside/downside room looks like, or whether a target is within a normal excursion. This is a statistical cone, NOT a prediction — quote it as possibilities with the uncertainty, never as a forecast. One call per coin per turn is enough.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    interval: { type: 'string', description: 'Timeframe, e.g. 15m (default: the chart\'s current interval).' },
                    horizon_bars: { type: 'number', description: 'How many bars ahead to project, 1–96 (default 24).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'run_screener',
            description:
                'Scan the WHOLE USDT-perp market at once (about 15 seconds when it filters or re-orders): price, 24h change, RSI(14) on 15m, EMA trend regime, the trader\'s own logged W/L for each coin, and LIVE strategy-book setups (range breakouts, pin bars, inside bars, gaps, divergences, failed breakouts). Use to find candidates across the market without the user switching charts — then drill into a coin with get_market_packet or get_chart_view.',
            parameters: {
                type: 'object',
                properties: {
                    top: { type: 'number', description: 'How many coins to return, 5–30 (default 15).' },
                    setupsOnly: { type: 'boolean', description: 'Read every coin and return only those with a live setup (default false).' },
                    sort: { type: 'string', enum: ['volume', 'movers', 'setups'], description: 'Row order: volume (default: only the biggest coins are read), the whole market\'s biggest 24h movers first, or most setups first.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'find_best_setups',
            description:
                'Scan the WHOLE USDT-perp market and RANK the best LIVE trade setups. It runs the market '
                + 'screener (every coin, about 15 seconds; 15m RSI/EMA regime, the strategy-book setup detectors '
                + 'and your own logged W/L for each coin), then scores every coin by measured confluence '
                + 'and returns the top candidates with a reason printed for every point. '
                + `Score = ${SCORE_FORMULA} `
                + 'This is NOT a probability, a win rate or a trade plan: no entry, stop or target is implied, '
                + 'a coin with a small 24h volume is hard to trade, '
                + 'and a quiet market honestly returns NO candidates. Use when the trader asks for the best '
                + 'setups, "what should I look at", or wants the market shortlisted. Then read one coin with '
                + 'get_market_packet (passing its symbol) before naming any level, or put it on the chart '
                + 'with switch_chart_symbol.',
            parameters: {
                type: 'object',
                properties: {
                    top: { type: 'number', description: 'Read only this many of the biggest coins by 24h volume (default: every coin).' },
                    limit: { type: 'number', description: 'How many ranked candidates to return, 1-20 (default 8).' },
                    minScore: { type: 'number', description: 'Minimum confluence score, 0-30 (default 3). Raise it for a stricter shortlist; lowering it on a thin market is a decision you must name.' },
                    direction: { type: 'string', enum: ['any', 'long', 'short'], description: 'Keep only one side (default any).' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'switch_chart_symbol',
            description:
                'Switch the trader\'s LIVE CHART to another coin. Writes the instrument into the shared chat '
                + 'session, so the Analyze chart, the Agents composer and the shell\'s instrument label all '
                + 'move together. Places NO order, writes NO journal row and runs NO analysis. Accepts a base '
                + '("ETH") or a pair ("ETHUSDT", "ETH/USDT"); only TRADING USDT perpetuals are accepted, '
                + 'checked against the live exchange universe when the feed answers. Use after find_best_setups '
                + 'or run_screener to put a candidate in front of the trader, or when they ask to "look at '
                + 'ETH", "switch the chart" or "show me SOL". IMPORTANT: this turn\'s default symbol is still '
                + 'the OLD coin — pass the new symbol EXPLICITLY to every market tool you call afterwards.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'The coin to show, e.g. ETHUSDT or ETH (required).' },
                },
                required: ['symbol'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'run_monte_carlo',
            description:
                'Run a Monte Carlo simulation on a CONCRETE trade setup you state (direction, entry, stop loss, 1–3 take profits): win rate, expected value per trade, TP/SL outcome probabilities, PnL percentile range, and — with account args — 100-trade drawdown/ruin risk and Kelly-optimal size. Use when the user asks about the odds of a plan, whether a risk/reward holds up, or before calling a setup high-probability. Levels are ABSOLUTE prices, not percentages.',
            parameters: {
                type: 'object',
                properties: {
                    direction: { type: 'string', enum: ['long', 'short'], description: 'Trade direction (buy = long, sell = short).' },
                    entry: { type: 'number', description: 'Entry price (absolute).' },
                    stop_loss: { type: 'number', description: 'Stop-loss price (absolute; below entry for long, above for short).' },
                    take_profits: {
                        type: 'array',
                        items: { type: 'number' },
                        description: '1–3 take-profit prices (absolute; above entry for long, below for short).',
                    },
                    atr: { type: 'number', description: 'ATR in PRICE units (e.g. 2.5, not 2.5%). Omit it and the app MEASURES ATR14 from the tape; a call that cannot be measured is refused, not simulated on an assumption. Supply it only to override the measurement (the receipt names a caller-supplied ATR).' },
                    symbol: { type: 'string', description: 'Perp symbol, e.g. ETHUSDT (default: the current chart symbol; label only).' },
                    timeframe: { type: 'string', description: 'Timeframe label, e.g. 1h (default: the chart\'s current interval).' },
                    num_simulations: { type: 'number', description: 'Simulation count, 100–5000 (default 1000).' },
                    max_steps: { type: 'number', description: 'Max candles per path before timeout, 10–1000 (default 100).' },
                    account_balance: { type: 'number', description: 'With position_size AND leverage: account balance for the 100-trade ruin-risk run.' },
                    position_size: { type: 'number', description: 'With account_balance AND leverage: size per trade in account currency.' },
                    leverage: { type: 'number', description: 'With account_balance AND position_size: leverage multiplier.' },
                },
                required: ['direction', 'entry', 'stop_loss', 'take_profits'],
                additionalProperties: false,
            },
        },
    },
];
