/** The most characters of one tool result that reach the model. A full read of the chart studies fits. */
export const MAX_TOOL_CONTENT_CHARS = 12_000;

/**
 * Tools with a limit of their own, in characters. Each holds the longest normal result of the tool whole: a list cut
 * at the end reads as a complete, shorter list.
 */
export const TOOL_BUDGETS: Record<string, number> = {
    // Market data.
    get_market_packet: 6000,
    get_all_timeframes: 8000,
    // 60 candles of about 64 characters each, plus the order book and the drawings.
    get_chart_view: 8000,
    get_chart_studies: 3000,
    get_key_levels: 4000,
    project_future_price: 2400,

    // Searches across coins and setups. Each row carries its reasons.
    run_screener: 4000,
    find_best_setups: 4000,
    scout_market: 1800,
    scan_setups: 4000,
    scan_playbooks: 3200,
    setup_replay: 3200,

    // Market structure and order flow.
    volume_profile: 3600,
    auction_state: 3600,
    amt_auction_snapshot: 3600,
    naked_pocs: 3000,
    order_flow: 3000,
    effort_vs_result: 3000,
    vwap: 2400,
    get_regime: 3400,
    swing_structure: 3800,
    liquidity: 3200,
    imbalances: 3000,
    sr_zones: 3000,
    wyckoff_events: 3000,
    divergences: 3200,
    derivatives_state: 3600,
    btc_relative: 2800,
    spot_vs_perp: 2600,

    // The trader's record and risk. An open position that is cut off is a position the model doesn't know about.
    get_trade_log: 4000,
    risk_state: 3000,
    run_review: 4000,
    get_setup_history_stats: 2600,
    setup_base_rate: 2600,
    playbook_attribution: 3000,
    meta_label: 2800,
    trade_math: 2600,

    // Receipts. A refusal must keep every reason, or the model can't correct the call.
    propose_session_plan: 2400,
    propose_rule_change: 2400,
    list_self_changes: 2600,
    skill_manage: 2400,
    memory: 1600,
    update_plan: 800,
    paper_account: 2200,
    paper_order: 1600,

    // The search stops at a whole hit and says how many it left out.
    session_search: 3000,
};
