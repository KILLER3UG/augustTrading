/** The tools a Chat-surface answer may call. */

/** Tools that work without a chart on screen. The executor enforces this list too, so a tool a model
 *  makes up is refused. `check-contracts` pins it. */
export const CHAT_SURFACE_TOOLS = [
    // Live market.
    'get_price_snapshot', 'get_order_book', 'get_derivatives',
    'get_liquidations', 'get_session_context', 'get_market_packet', 'get_all_timeframes',
    'get_btc_context', 'get_indicators', 'project_future_price', 'amt_auction_snapshot',
    // Computed levels, flow and regime, so the model reads them instead of estimating.
    'get_key_levels', 'volume_profile', 'naked_pocs', 'vwap', 'order_flow',
    'effort_vs_result', 'auction_state', 'get_regime', 'trade_math',
    // Structure, base rates and the desk's own state.
    'swing_structure', 'liquidity', 'imbalances', 'sr_zones', 'wyckoff_events',
    'setup_base_rate', 'signal_list', 'desk_state', 'playbook_attribution', 'risk_state',
    // Positioning, cross-market reads and playbook scans.
    'derivatives_state', 'btc_relative', 'scan_playbooks', 'setup_replay', 'divergences', 'spot_vs_perp', 'scout_market', 'meta_label',
    // The trader's own history.
    'get_trade_log', 'recall', 'get_setup_history_stats', 'recall_chat',
    // Discovery and simulation.
    'web_search', 'scan_setups', 'run_screener', 'run_monte_carlo',
    // Neither needs a chart here: one ranks coins, the other changes the dock's chart.
    'find_best_setups', 'switch_chart_symbol',
    // Memory, skills and tools the model may edit. `skill_view` must stay: the prompt tells the model to
    // open a matching skill before acting.
    'skill_view', 'skill_index', 'skill_write', 'write_memory_note', 'get_notebook_map', 'propose_strategy',
    'amend_memory', 'forge_tool',
    'remember', 'read_memory', 'forget',
    // The names the memory index tells the model to call. The three above are older aliases.
    'memory_read', 'memory_add', 'memory_update', 'memory_delete', 'memory_search_sessions',
    // The system prompt names these, so they must be here.
    'memory', 'session_search', 'skill_manage',
    // A checklist for this turn only.
    'update_plan',
    // Pauses the turn until the trader answers.
    'ask_user_input',
    // Proposes a corrected outcome. The journal changes only when the trader confirms the card.
    'correct_trade_outcome',
    // Changes to an open plan, and a read-only review.
    'update_trade', 'close_trade', 'run_review',
    // The proposals make a card. Only the trader's confirmation applies one.
    'propose_risk_change',
    'propose_strategy_activation',
    'refresh_journal_review',
    'propose_session_plan', 'propose_rule_change',
    'propose_ai_setting_change',
    // Goals.
    'list_goals', 'open_goal', 'create_goal', 'update_goal', 'restore_goal',
    // August's own changes. The two writes are refused unless the trader turned self-modification on, and
    // always in an unattended run.
    'list_self_changes', 'propose_self_change', 'revert_self_change',
    // Present a trade plan. No alert is set from here, and the receipt says so.
    'present_trade',
    // Skipping a trade is a decision too, and is recorded.
    'decline_trade',
    // Record a call, to be graded later.
    'emit_signal',
    // Read a tool result again after it was shortened.
    'read_tool_output',
    // Agreement across timeframes.
    'scan_confluence',
    // Drawn into the store the dock's chart loads.
    'draw_on_chart', 'mark_trade_levels', 'draw_tool_levels', 'clear_chart_drawings',
    // The simulated broker. Orders cannot touch its equity, limits or closed trades.
    'paper_account', 'paper_order',
];
