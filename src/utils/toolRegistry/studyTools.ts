/** Tools that work something out from candles, past trades or the web. */

import type { ToolRegistryEntry } from './types';

export const STUDY_TOOLS: readonly ToolRegistryEntry[] = [
    {
        name: 'volume_profile', label: 'volume profile', kind: 'compute', activity: 'Building the volume profile',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'naked_pocs', label: 'naked POCs', kind: 'compute', activity: 'Scanning for naked POCs',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'vwap', label: 'anchored VWAP', kind: 'compute', activity: 'Computing anchored VWAP',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'order_flow', label: 'order flow', kind: 'compute', activity: 'Reading order flow',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'effort_vs_result', label: 'effort vs result', kind: 'compute', activity: 'Weighing effort against result',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'auction_state', label: 'auction state', kind: 'compute', activity: 'Reading the auction state',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'get_regime', label: 'regime', kind: 'compute', activity: 'Classifying the regime',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'trade_math', label: 'trade math', kind: 'compute', activity: 'Computing the trade math',
        deskGrant: true,
    },
    {
        name: 'swing_structure', label: 'swing structure', kind: 'compute', activity: 'Reading swing structure',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'liquidity', label: 'liquidity', kind: 'compute', activity: 'Mapping resting liquidity',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'imbalances', label: 'imbalances', kind: 'compute', activity: 'Scanning fair value gaps',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'sr_zones', label: 'S/R zones', kind: 'compute', activity: 'Clustering S/R zones',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'wyckoff_events', label: 'Wyckoff events', kind: 'compute', activity: 'Detecting Wyckoff events',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'setup_base_rate', label: 'setup base rate', kind: 'read', activity: 'Measuring the setup base rate',
        deskGrant: true,
    },
    { name: 'desk_state', label: 'desk state', kind: 'read', activity: 'Reading what the desk holds', deskGrant: true },
    { name: 'signal_list', label: 'open signals', kind: 'read', activity: 'Reading the open signals', deskGrant: true },
    {
        name: 'signal_track_record', label: 'signal track record', kind: 'read', activity: 'Reading the signal track record',
        deskGrant: true,
    },
    {
        name: 'playbook_attribution', label: 'playbook attribution', kind: 'read', activity: 'Measuring playbook attribution',
        deskGrant: true,
    },
    {
        name: 'risk_state', label: 'risk state', kind: 'read', activity: 'Reading the risk state',
        deskGrant: true,
    },
    {
        name: 'derivatives_state', label: 'derivatives state', kind: 'read', activity: 'Reading the derivatives state',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'btc_relative', label: 'BTC relative', kind: 'compute', activity: 'Comparing against BTC',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'scan_playbooks', label: 'playbook scan', kind: 'compute', activity: 'Scanning the playbooks',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'setup_replay', label: 'setup replay', kind: 'compute', activity: 'Replaying historical setups',
        deskGrant: true, cacheable: true,
    },
    {
        name: 'divergences', label: 'divergences', kind: 'compute', activity: 'Scanning RSI/MACD/CVD divergences',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'spot_vs_perp', label: 'spot vs perp', kind: 'compute', activity: 'Comparing spot vs perp flow',
        deskGrant: true, cacheable: true, marketTool: true, marketRead: true,
    },
    {
        name: 'amt_auction_snapshot', label: 'AMT snapshot', kind: 'compute', activity: 'Reading the auction',
        deskGrant: true, cacheable: true, marketTool: true, marketRead: true,
    },
    {
        name: 'scout_market', label: 'market scout', kind: 'search', activity: 'Scouting multi-symbol tape',
        deskGrant: true, cacheable: true, marketTool: true, marketRead: true,
    },
    {
        name: 'meta_label', label: 'meta label', kind: 'compute', activity: 'Reading the meta label',
        deskGrant: true,
    },
    {
        name: 'get_btc_context', label: 'BTC context', kind: 'read', activity: 'Reading BTC context',
        deskGrant: true, marketTool: true, marketRead: true,
    },
    {
        name: 'recall', label: 'notebook recall', kind: 'search', activity: 'Recalling the notebook',
        deskGrant: true, memoryGated: true,
    },
    {
        name: 'get_setup_history_stats', label: 'setup history', kind: 'read', activity: 'Reading setup history',
        deskGrant: true, cacheable: true, marketTool: true, marketRead: true,
    },
    {
        name: 'web_search', label: 'web search', kind: 'search', activity: 'Searching the web',
        deskGrant: true, cacheable: true, untrusted: true,
    },
    {
        name: 'scan_setups', label: 'scan setups', kind: 'search', activity: 'Scanning for setups',
        deskGrant: true, cacheable: true, marketTool: true, marketRead: true,
        labelAliases: ['scan chart skills'],
    },
    {
        name: 'scan_confluence', label: 'confluence scan', kind: 'compute', activity: 'Scanning multi-TF confluence',
        deskGrant: true, cacheable: true, marketTool: true, marketRead: true,
    },
    {
        name: 'get_trade_log', label: 'trade log', kind: 'read', activity: 'Reading the trade log',
        deskGrant: true, marketRead: true,
    },
    {
        name: 'project_future_price', label: 'price projection', kind: 'compute', activity: 'Projecting prices',
        deskGrant: true, cacheable: true, marketTool: true, marketRead: true,
    },
    {
        name: 'emit_signal', label: 'signal', kind: 'present', activity: 'Emitting signal',
        deskGrant: true, stateful: true, actionable: { verb: 'emitted', failNoun: 'signal' },
    },
    {
        name: 'get_indicators', label: 'indicators', kind: 'read', activity: 'Reading indicators',
        deskGrant: true, marketTool: true, marketRead: true,
    },
    {
        name: 'recall_chat', label: 'session search', kind: 'search', activity: 'Searching the session',
        deskGrant: true, memoryGated: true,
    },
    {
        name: 'run_screener', label: 'screener', kind: 'compute', activity: 'Running the screener',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'run_monte_carlo', label: 'monte carlo', kind: 'compute', activity: 'Running Monte Carlo',
        deskGrant: true, marketTool: true, marketRead: true,
    },
    {
        name: 'find_best_setups', label: 'best setups', kind: 'compute', activity: 'Ranking the best setups',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'switch_chart_symbol', label: 'chart switch', kind: 'draw', activity: 'Switching the chart symbol',
        deskGrant: true, stateful: true,
    },
];
