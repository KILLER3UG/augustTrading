/** Tools for plans, goals, open trades, paper trading and settings. */

import type { ToolRegistryEntry } from './types';

export const DESK_TOOLS: readonly ToolRegistryEntry[] = [
    {
        name: 'update_plan', label: 'update plan', kind: 'write', activity: 'Updating turn plan',
        deskGrant: true, stateful: true,
    },
    {
        name: 'list_goals', label: 'goal list', kind: 'read', activity: 'Reading the goals',
        deskGrant: true,
    },
    {
        name: 'open_goal', label: 'goal reader', kind: 'read', activity: 'Opening a goal',
        deskGrant: true,
    },
    {
        name: 'create_goal', label: 'goal creation', kind: 'write', activity: 'Creating a goal',
        deskGrant: true, stateful: true,
    },
    {
        name: 'update_goal', label: 'goal update', kind: 'write', activity: 'Updating a goal',
        deskGrant: true, stateful: true,
    },
    {
        name: 'restore_goal', label: 'goal restore', kind: 'write', activity: 'Restoring a goal version',
        deskGrant: true, stateful: true,
    },
    {
        name: 'list_self_changes', label: 'change ledger', kind: 'read', activity: 'Reading the change ledger',
        deskGrant: true,
    },
    {
        name: 'propose_self_change', label: 'self-change', kind: 'write', activity: 'Changing its own harness',
        deskGrant: true, stateful: true,
    },
    {
        name: 'revert_self_change', label: 'self-change undo', kind: 'write', activity: 'Reverting a self-change',
        deskGrant: true, stateful: true,
    },
    {
        name: 'ask_user_input', label: 'ask trader', kind: 'other', activity: 'Asking the trader',
        deskGrant: true, stateful: true,
    },
    {
        name: 'correct_trade_outcome', label: 'settlement correction', kind: 'write', activity: 'Proposing a settlement correction',
        deskGrant: true, stateful: true,
    },
    {
        name: 'update_trade', label: 'update trade', kind: 'write', activity: 'Proposing a level change',
        deskGrant: true, stateful: true, labelAliases: ['trade level change'],
    },
    {
        name: 'close_trade', label: 'close trade', kind: 'write', activity: 'Proposing a close',
        deskGrant: true, stateful: true, labelAliases: ['trade close'],
    },
    {
        name: 'run_review', label: 'run review', kind: 'read', activity: 'Running a review',
        deskGrant: true, labelAliases: ['review'],
    },
    {
        name: 'propose_risk_change', label: 'risk limit change', kind: 'write', activity: 'Proposing a risk limit change',
        deskGrant: true, stateful: true,
    },
    {
        name: 'propose_strategy_activation', label: 'strategy state change', kind: 'write', activity: 'Proposing a strategy state change',
        deskGrant: true, stateful: true,
    },
    {
        name: 'propose_session_plan', label: 'session plan', kind: 'write', activity: 'Proposing the session plan',
        deskGrant: true, stateful: true,
    },
    {
        name: 'propose_rule_change', label: 'rule proposal', kind: 'write', activity: 'Proposing a trading rule',
        deskGrant: true, stateful: true,
    },
    {
        name: 'propose_ai_setting_change', label: 'ai setting', kind: 'write', activity: 'Proposing an AI setting change',
        deskGrant: true, stateful: true, labelAliases: ['propose ai setting change'],
    },
    {
        name: 'refresh_journal_review', label: 'refresh journal review', kind: 'read', activity: 'Refreshing journal review',
        deskGrant: true, stateful: true,
    },
    { name: 'paper_account', label: 'paper account', kind: 'read', activity: 'Reading paper account', deskGrant: true },
    { name: 'paper_watch', label: 'live trade watch', kind: 'read', activity: 'Watching live paper trades', deskGrant: true, stateful: true },
    { name: 'paper_order', label: 'paper order', kind: 'write', activity: 'Placing paper order', deskGrant: true, stateful: true },
    { name: 'profile_list', label: 'list profiles', kind: 'read', activity: 'Listing profiles', deskGrant: true },
    { name: 'profile_create', label: 'create profile', kind: 'write', activity: 'Creating profile', deskGrant: true, stateful: true },
    { name: 'profile_setup', label: 'setup profile', kind: 'write', activity: 'Setting up profile', deskGrant: true, stateful: true },
    { name: 'profile_use', label: 'use profile', kind: 'read', activity: 'Switching session profile', deskGrant: true, stateful: true },
    { name: 'desk_settings_read', label: 'read settings', kind: 'read', activity: 'Reading desk settings', deskGrant: true },
    { name: 'desk_settings_write', label: 'update settings', kind: 'write', activity: 'Updating desk settings', deskGrant: true, stateful: true },
];
