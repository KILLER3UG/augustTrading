/** Which saved data goes into a backup, how large it may be, and what a restore may write. */

import { listedKeyFor, PREF_KEYS } from '../PreferencesService';

/**
 * Left out of a backup on purpose: which page was open, and traces of crashes. A key that is in no list fails
 * `tests/localStorageBackupAudit.test.ts`.
 */
export const EPHEMERAL_LOCAL_STORAGE_KEYS: readonly string[] = [
    'august_surface_v1',
    'lastPromiseError',
    'lastGlobalError',
    'lastCrashError',
    'august.composer.promptHistory.v1',
];

/**
 * Stores that write to `localStorage` directly and not through `PreferencesService`. In a browser both are the same
 * place, on a phone they are not, so a backup must read and restore these keys in `localStorage` itself. The keys end in
 * `_<user>` or `:<user>`. A store that nothing writes any more leaves this list. `scripts/check-contracts.cjs` checks
 * that, and that a restore accepts each of them.
 */
export const RAW_LOCAL_STORAGE_PREFIXES: readonly string[] = [
    'profile_memory_v1',
    'learning_rules_v2',
    'agents_bots_v1',
    'agents_groups_v1',
    'model_performance_data',
    'rolling_window_data',
    'model_confidence_calibration',
    'confidence_calibration',
    'memory_amendments_v1',
    'august_harness_lessons_v1',
    'trader_learning_v1',
    'trader_learner_counter_v1',
    'august_starred_models_v1',
    // The width of the menu on the left.
    'nav_rail_width_v1',
    // The width of the right panel, one key per page.
    'right_panel_width_v1',
    // The width of the opened menu, and the height of the paper trading panel.
    'nav_rail_expanded_px_v1',
    'august_paper_drawer_height_v1',
    // Trading data and small settings. The crash traces above stay out.
    'agent_threads_opened_v1',
    'desk_idle_motion_v1',
    'thinking_leak_bin_v1',
    'last_active_user',
    'approval_rules_v1',
    // Plain text, not JSON (`RAW_STRING_ENVELOPE`).
    'trade_chat_active_v1',
    'trade_watches_v1',
    'trade_declines_v1',
    'trade_level_arms_v1',
    'trade_level_hits_v1',
    'trade_plan_fills_v1',
    'trade_drawings_v1',
    'trade_session_drawings_v1',
    // Where things stand on the page, and which switches are on.
    'august_chart_favorites_v1',
    'august_chart_favbar_pos_v1',
    'august_trade_mode_v1',
    'chart_indicators_v1',
    'conversation_pins_v1',
    'guard_day_latch_v1',
    'training_capture_v1_enabled',
    'trade_chat_sessions_v1',
    // The full tool results behind the rows of a chat.
    'trade_tool_payloads_v1',
    'desk_tools_forged_v1',
    'mcp_servers_v1',
    'trading_checklist_v1',
    'workspace_layout_v1',
    'august_bulk_delete_audit_v1',
    'august_model_picker_free_only_v1',
    'trade_tf_bar_v1',
    'harness_settings_v1',
    // The exchange whose prices are shown. Restoring without it would switch back to Binance unnoticed.
    'august_market_venue_v1',
    // The signals and how they ended.
    'signal_ledger_v1',
    // The log of the regular market scan.
    'candidate_log_v1',
    // What August taught itself from its graded calls (learning/deskReview): notes, lessons and rules.
    'desk_review_v1',
    'desk_rules_v1',
    // The trader's standing triggers, and tasks handed to August.
    'standing_triggers_v1',
    'background_tasks_v1',
    // How often each feature is used, for `npm run bench:usage`.
    'feature_usage_v1',
    // The plans that August follows, with their path and review.
    'tracked_positions_v1',
    'tracked_diagnoses_v1',
    'tracked_diagnosis_queue_v1',
    'session_plan_v1',
    'candidate_lessons_v1',
    'active_trading_rules_v1',
];

export const isRawLocalStorageKey = (key: string): boolean =>
    RAW_LOCAL_STORAGE_PREFIXES.some(p => key === p || key.startsWith(`${p}_`) || key.startsWith(`${p}:`));

/** Drawings: one file per chat on the desktop. */
export const DRAWING_PREFIXES: readonly string[] = ['trade_session_drawings_v1_', 'trade_session_model_v1_'];

/**
 * The largest size per store. Each is above the limit of the store itself, so a normal backup is never cut. A store
 * that is too large is left out and named, and the data on the device stays as it is.
 */
export const EXPORT_KEY_CAPS: ReadonlyArray<{ prefix: string; bytes: number }> = [
    // The chat files may be this large on the desktop, without pictures.
    { prefix: 'trade_chat_sessions_v1', bytes: 32 * 1024 * 1024 },
    // Kept apart from the chats, so that large results don't push chats out of the backup.
    { prefix: 'trade_tool_payloads_v1', bytes: 256 * 1024 },
    { prefix: 'trade_session_drawings_v1', bytes: 1024 * 1024 },
    { prefix: 'trade_session_model_v1', bytes: 1024 * 1024 },
    { prefix: 'desk_tools_forged_v1', bytes: 256 * 1024 },
    { prefix: 'trading_checklist_v1', bytes: 64 * 1024 },
    // Just above the store's own limit of 200 KiB.
    { prefix: 'signal_ledger_v1', bytes: 256 * 1024 },
    // Just above `CANDIDATE_LOG_BYTE_CAP` (480 KiB).
    { prefix: 'candidate_log_v1', bytes: 512 * 1024 },
    // 30 reviews and 40 lessons, and 40 rules.
    { prefix: 'desk_review_v1', bytes: 128 * 1024 },
    { prefix: 'desk_rules_v1', bytes: 128 * 1024 },
    // 12 triggers, and 30 tasks with 8 checks each.
    { prefix: 'standing_triggers_v1', bytes: 64 * 1024 },
    { prefix: 'background_tasks_v1', bytes: 128 * 1024 },
    // 120 days with 16 counters each.
    { prefix: 'feature_usage_v1', bytes: 64 * 1024 },
    // Room for a full store: 100 closed positions with all their points.
    { prefix: 'tracked_positions_v1', bytes: 8 * 1024 * 1024 },
    { prefix: 'tracked_diagnoses_v1', bytes: 8 * 1024 * 1024 },
    { prefix: 'tracked_diagnosis_queue_v1', bytes: 256 * 1024 },
];

/** What a restore may write. A backup file could be made by someone else, so other keys are skipped and reported. */
const RESTORABLE_PREFERENCE_KEYS: ReadonlySet<string> = new Set<string>([
    ...(Object.values(PREF_KEYS) as string[]),
    // Settings that are not in `PREF_KEYS`.
    'model_catalog_sweep_v1',
    'session_usage_v1',
    'trading_checklist_v1',
    'memory_amendments_v1',
    'august_harness_lessons_v1',
    'thinking_leak_bin_v1',
]);

const RESTORABLE_PREFERENCE_KEY_PREFIXES: readonly string[] = [
    // What August remembers of the trader, how each skill stands, what the trader refused, and suggestions that wait.
    'curated_memory_v1_',
    'curated_memory_migrated_v1_',
    'skill_meta_v1_',
    'rejected_fingerprints_v1_',
    'memory_amendments_v1:',
    'harness_optimization_v1_',
    // Whether August may work in the background.
    'autonomy_settings_v1_',
    // What August learned, per trader.
    'memory_files_v1_',
    'memory_files_v2_',
    'memory_files_corrupt_v1_',
    'memory_injections_v1_',
    'learning_rules_v2_',
    'global_learning_state_',
    'rl_signals_data',
    'profile_memory_v1',
    'august_starred_models_v1',
    'monthly_report_v1_',
    'meta_calibration_v1_',
    'regime_ledger_v1_',
    'preflight_results_v1_',
    // No longer used, but older backups hold them.
    'skill_graveyard_v1_',
    'strategy_regime_matrix_v1_',
    'weekly_review_v1_',
    'weekly_rollup_v1_',
    'pass_mining_v1_',
    'skill_veto_ledger_v1_',
    'belief_challenge_v1_',
    'learning_proposals_v1',
    'skill_drafts_v1',
    'session_review_counter_v1',
    'session_review_drafted_v1',
    'session_review_open_theses_v1',
    'session_review_resolver_v1',
    'trader_learning_v1',
    'trader_learner_counter_v1',
    'supervisor_auto_v1',
    'supervisor_last_run_v1',
    'learning_judge_gate_v1_',
    'learning_measure_v1_',
    // The signals and how they ended.
    'signal_ledger_v1',
    // The log of the regular market scan.
    'candidate_log_v1',
    // What August taught itself.
    'desk_review_v1',
    'desk_rules_v1',
    // Standing triggers and background tasks.
    'standing_triggers_v1',
    'background_tasks_v1',
    'feature_usage_v1',
    // The plans that August follows.
    'tracked_positions_v1_',
    'tracked_diagnoses_v1_',
    'tracked_diagnosis_queue_v1_',
    'session_plan_v1_',
    'candidate_lessons_v1_',
    'active_trading_rules_v1_',
    // When each skill was last revised. Without it, a skill would be revised again for the same trades.
    'skill_revision_state_v1:',
    // The trader's own instructions. Older backups can also hold automations, which no longer exist and are ignored.
    'prompt_overrides_v1_',
    'strategy_docs_v1_',
    'automations_v1_',
    'automation_runs_v1_',
    'automation_last_seen_v1_',
    // Watches, levels, chats and drawings.
    'trade_level_hits_v1',
    'trade_level_arms_v1',
    'trade_plan_fills_v1',
    'trade_watches_v1',
    'trade_declines_v1',
    'trade_chat_sessions_v1_',
    'trade_chat_active_v1_',
    'trade_drawings_v1_',
    'trade_session_drawings_v1_',
    'trade_session_model_v1_',
    'trade_tf_bar_v1',
    // Where things stand on the page, and which switches are on.
    'august_chart_favorites_v1',
    'august_chart_favbar_pos_v1',
    'august_trade_mode_v1',
    'chart_indicators_v1',
    'conversation_pins_v1',
    'guard_day_latch_v1',
    'training_capture_v1_enabled',
    'august_market_venue_v1_',
    'workspace_layout_v1',
    'august_bulk_delete_audit_v1',
    'august_model_picker_free_only_v1',
    // Bots and the trader's own tools.
    'agents_bots_v1',
    'agents_groups_v1',
    'agent_threads_opened_v1',
    'desk_tools_forged_v1',
    'mcp_servers_v1_',
    // The paper account. Without it, a restore would bring back the trades but not their account.
    'paper_account_v1_',
    'global_memory_v1',
    'profile_memory_ext_v1_',
    'desk_idle_motion_v1',
    // Whatever a backup holds must be accepted here. `scripts/check-contracts.cjs` compares the two lists.
    'model_confidence_calibration',
    'approval_rules_v1',
    'trade_tool_payloads_v1',
    'nav_rail_width_v1',
    'nav_rail_expanded_px_v1',
    'august_paper_drawer_height_v1',
    'right_panel_width_v1',
    // The rest of the app.
    'harness_settings_v1',
    'book_drafts_seeded_v1',
    'august_active_user',
    'last_active_user',
    'august_sidebar_pane',
    // Keys of `PREF_KEYS` with a user name.
    'data_version_',
    'last_session_',
    'last_trade_count_',
];

/** Desktop backups can hold keys in the spelling of their file names, so both count. */
export const isRestorablePreferenceKey = (key: string): boolean =>
    RESTORABLE_PREFERENCE_KEYS.has(key)
    || RESTORABLE_PREFERENCE_KEY_PREFIXES.some(prefix => key.startsWith(prefix) || key.startsWith(listedKeyFor(prefix)));
