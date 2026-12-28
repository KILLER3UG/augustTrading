/** Tools for the notebook, memory, skills and proposals the trader has to accept. */

import type { ToolRegistryEntry } from './types';

export const MEMORY_TOOLS: readonly ToolRegistryEntry[] = [
    {
        name: 'write_memory_note', label: 'memory note', kind: 'write', activity: 'Writing a memory note',
        deskGrant: true, memoryGated: true, stateful: true,
        actionable: { verb: 'saved', failNoun: 'memory note' },
    },
    {
        name: 'get_notebook_map', label: 'notebook map', kind: 'read', activity: 'Reading the notebook map',
        deskGrant: true, memoryGated: true,
    },
    {
        name: 'skill_index', label: 'skills list', kind: 'read', activity: 'Listing skills',
        deskGrant: true, memoryGated: true,
    },
    {
        name: 'skill_write', label: 'skill write', kind: 'write', activity: 'Writing a skill',
        deskGrant: true, memoryGated: true, stateful: true,
        actionable: { verb: 'saved', failNoun: 'skill write' },
        labelAliases: ['skill proposal', 'skill revision'],
    },
    {
        name: 'propose_strategy', label: 'strategy plan', kind: 'present', activity: 'Proposing a plan',
        deskGrant: true, stateful: true, actionable: { verb: 'proposed', failNoun: 'strategy plan' },
    },
    {
        name: 'amend_memory', label: 'amend memory', kind: 'write', activity: 'Amending memory',
        deskGrant: true, memoryGated: true, stateful: true,
        actionable: { verb: 'amended', failNoun: 'memory amendment' },
    },
    {
        name: 'forge_tool', label: 'forge tool', kind: 'write', activity: 'Forging a tool',
        deskGrant: true, stateful: true, actionable: { verb: 'proposed', failNoun: 'desk tool' },
    },
    {
        name: 'skill_view', label: 'skill reader', kind: 'read', activity: 'Reading a skill',
        deskGrant: true, memoryGated: true, aliases: ['skill_reader', 'read_skill'],
    },
    {
        name: 'remember', label: 'remember', kind: 'write', activity: 'Remembering something',
        deskGrant: true, memoryGated: true, stateful: true, actionable: { verb: 'saved', failNoun: 'memory' },
    },
    {
        name: 'read_memory', label: 'read memory', kind: 'read', activity: 'Reading a memory',
        deskGrant: true, memoryGated: true,
    },
    {
        name: 'forget', label: 'forget', kind: 'write', activity: 'Forgetting a memory',
        deskGrant: true, memoryGated: true, stateful: true, actionable: { verb: 'removed', failNoun: 'memory removal' },
    },
    {
        name: 'memory_read', label: 'read memory', kind: 'read', activity: 'Reading a memory',
        deskGrant: true, memoryGated: true,
    },
    {
        name: 'memory_add', label: 'remember', kind: 'write', activity: 'Remembering something',
        deskGrant: true, memoryGated: true, stateful: true, actionable: { verb: 'saved', failNoun: 'memory' },
    },
    {
        name: 'memory_update', label: 'amend memory', kind: 'write', activity: 'Amending memory',
        deskGrant: true, memoryGated: true, stateful: true, actionable: { verb: 'updated', failNoun: 'memory update' },
    },
    {
        name: 'memory_delete', label: 'forget', kind: 'write', activity: 'Forgetting a memory',
        deskGrant: true, memoryGated: true, stateful: true, actionable: { verb: 'removed', failNoun: 'memory removal' },
    },
    {
        name: 'memory_search_sessions', label: 'session search', kind: 'search', activity: 'Searching the session',
        deskGrant: true, memoryGated: true,
    },
    {
        name: 'memory', label: 'curated memory', kind: 'write', activity: 'Updating curated memory',
        deskGrant: true, memoryGated: true, stateful: true, actionable: { verb: 'saved', failNoun: 'curated memory write' },
    },
    {
        name: 'session_search', label: 'session search', kind: 'search', activity: 'Searching the session',
        deskGrant: true, memoryGated: true,
    },
    {
        name: 'suggest_next', label: 'next step', kind: 'present', activity: 'Offering the next step',
        deskGrant: true,
    },
    {
        name: 'standing_trigger', label: 'standing trigger', kind: 'write', activity: 'Setting a standing trigger',
        deskGrant: true, stateful: true,
    },
    {
        name: 'background_task', label: 'background task', kind: 'write', activity: 'Handing off a background task',
        deskGrant: true, stateful: true,
    },
    {
        name: 'desk_rules', label: 'desk rules', kind: 'read', activity: 'Reading what the desk learned',
        deskGrant: true,
    },
    {
        name: 'skill_manage', label: 'skill manage', kind: 'write', activity: 'Managing skill lifecycle',
        deskGrant: true, memoryGated: true, stateful: true, actionable: { verb: 'updated', failNoun: 'skill manage' },
    },
];
