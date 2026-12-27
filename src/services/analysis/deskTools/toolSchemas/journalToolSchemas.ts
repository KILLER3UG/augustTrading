import { DeskToolDefinition } from '../types';
import { KLINE_INTERVALS_5M_TO_1D, KLINE_INTERVALS_ALL_INTRADAY_1D } from '../../../../utils/chartIntervals';

export const JOURNAL_TOOL_DEFINITIONS: DeskToolDefinition[] = [

    {
        type: 'function',
        function: {
            name: 'get_session_context',
            description:
                'Current trading session, kill zones, weekend/weekly-close flags, and timing warnings. Call when session risk matters.',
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
            name: 'get_price_snapshot',
            description:
                'Perp price + recent OHLCV summary for one timeframe. Use when hybrid data is missing a TF or you need a fresh print. Works for ANY symbol — scan another coin without the user switching charts.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    interval: {
                        type: 'string',
                        enum: KLINE_INTERVALS_ALL_INTRADAY_1D,
                        description: 'Candle interval. Default 1h. Unsupported intervals are rejected explicitly.',
                    },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_indicators',
            description:
                'On-demand technical studies for one symbol/timeframe. Ask for a named study when you need a read the hybrid snapshot does not carry (e.g. "is OBV diverging?", "what does Ichimoku say?"). The hybrid snapshot already includes the core set — do not request "core" to repeat it.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    interval: {
                        type: 'string',
                        enum: KLINE_INTERVALS_5M_TO_1D,
                        description: 'Candle interval. Default 1h.',
                    },
                    studies: {
                        type: 'array',
                        items: { type: 'string', enum: ['core', 'momentum', 'regime', 'volume', 'vwap', 'ichimoku', 'structure', 'taAverages', 'taBands', 'taOscillators', 'taTrend', 'taVolatility', 'taVolumeFlow', 'taOverlays'] },
                        description: 'Which studies to compute (up to 3 per call). "momentum"=ROC/momentum score/divergence, "regime"=ADX + trend-vs-reversion, "volume"=OBV/CVD/volume profile, "vwap", "ichimoku", "structure"=nearest support/resistance + daily pivots + Fibonacci + psychological levels. The "ta*" groups are the wider study catalogue: "taAverages"=HMA/ZLEMA/VIDYA/ALMA/LSMA/DEMA/TEMA/KAMA/VWMA, "taBands"=Donchian/SuperTrend/Kroll/Alligator, "taOscillators"=PPO/CMO/Connors RSI/Fisher/TSI/SMI/Schaff/Coppock/DPO/Ultimate/Elder Ray/TTM Squeeze, "taTrend"=Aroon/Vortex/bar state (whether the last bar of this interval expanded, swept or stayed inside the previous closed bar), "taVolatility"=historical vol/Chaikins vol/Mass/Ulcer/Choppiness, "taVolumeFlow"=Chaikin Oscillator/EoM/Klinger/PVI-NVI/PVT/VFI, "taOverlays"=pivots/ZigZag/Fractals.',
                    },
                },
                required: ['studies'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_setup_history_stats',
            description:
                'Your own logged track record for a setup type: sample size, win rate with its Wilson 95% interval, average R, last outcome, worst lesson. Use to check a claim like "this setup usually fails" against the journal before asserting it. For the sample-conditioned rate the signal loop measures (regime/playbook filters, refuses thin samples), call setup_base_rate instead.',
            parameters: {
                type: 'object',
                properties: {
                    symbol: { type: 'string', description: 'Any perp symbol, e.g. ETHUSDT (default: the current chart symbol).' },
                    direction: { type: 'string', enum: ['Long', 'Short', 'Neutral'], description: 'Trade direction to filter by.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_trade_log',
            description:
                'The journal itself, oldest-first: one compact row per logged trade (including live/settled paper trades when scoped by profile) with ISO time, outcome, PnL ($ and leveraged %), price-measured R, strategy, and discipline tags. Pass `profile: "all"` to read EVERY profile together (ace, Gemini, Claude, etc.) or a specific profile name, plus `include_strategy_edges: true` to see which strategies are WINNING (to replicate) and which are LOSING (to invert or avoid, with opposite-direction hints and saved post-mortem lessons). Aggregates for one setup type are get_setup_history_stats.',
            parameters: {
                type: 'object',
                properties: {
                    profile: { type: 'string', description: 'Profile to read: "all" for every profile together, a specific profile name (e.g. "ace", "Gemini", "Claude"), or omit for your current profile.' },
                    simulated: { type: 'string', enum: ['real', 'simulated', 'all'], description: 'Source filter: "all" (real + paper), "simulated" (paper only), or "real" (live journal only). Defaults to "all" when profile is specified, else "real".' },
                    include_strategy_edges: { type: 'boolean', description: 'Include strategyEdges (winnersToRepeat, losersToInvertOrAvoid with opposite-direction guidance, and recentLessons). Defaults to true when profile is specified.' },
                    limit: { type: 'integer', description: 'Most recent rows to return, 1-50 (default 20).' },
                    coin: { type: 'string', description: 'Base coin, e.g. BTC or BTCUSDT. Omit for the whole journal.' },
                    outcome: { type: 'string', enum: ['WIN', 'LOSS', 'PENDING', 'ENTRY_NOT_HIT', 'SKIPPED'], description: 'Only rows with this outcome.' },
                    strategy: { type: 'string', description: 'Substring of the strategy named at analysis time, or an exact strategy family.' },
                    since: { type: 'string', description: 'ISO date or datetime — only trades LOGGED at or after it, e.g. 2026-10-01.' },
                    records: { type: 'boolean', description: 'Return full journal records (default 5, max 20) instead of one-line rows: plan id, profile, both timestamps, entry/stop/targets, R with its cost siblings, excursions, models used, notes.' },
                },
                additionalProperties: false,
            },
        },
    },
];
