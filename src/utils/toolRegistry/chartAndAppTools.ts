/** Tools that draw, show a card, pass messages between agents or work on the code. */

import type { ToolRegistryEntry } from './types';

export const CHART_AND_APP_TOOLS: readonly ToolRegistryEntry[] = [
    {
        name: 'draw_on_chart', label: 'chart draw', kind: 'draw', activity: 'Drawing on the chart',
        stateful: true,
    },
    {
        name: 'draw_detected', label: 'draw detected', kind: 'draw', activity: 'Drawing the detected setup',
        stateful: true,
    },
    {
        name: 'draw_tool_levels', label: 'tool levels', kind: 'draw', activity: 'Drawing the tool levels',
        stateful: true,
    },
    {
        name: 'mark_trade_levels', label: 'level marks', kind: 'draw', activity: 'Marking levels',
        stateful: true,
    },
    {
        name: 'clear_chart_drawings', label: 'chart clear', kind: 'draw', activity: 'Clearing the chart',
        stateful: true,
    },
    {
        name: 'set_chart_timeframe', label: 'chart timeframe', kind: 'draw', activity: 'Changing the timeframe',
        stateful: true,
    },
    {
        name: 'toggle_chart_study', label: 'chart study', kind: 'draw', activity: 'Toggling a chart study',
        stateful: true,
    },
    {
        name: 'send_message', label: 'direct message', kind: 'write', activity: 'Messaging an agent',
        stateful: true,
    },
    {
        name: 'read_message', label: 'read inbox', kind: 'read', activity: 'Reading the inbox',
    },
    {
        name: 'load_tools', label: 'tool catalogue', kind: 'read', activity: 'Loading tools',
    },
    {
        name: 'read_tool_output', label: 'stored result', kind: 'read', activity: 'Reading a stored result',
        deskGrant: true,
    },
    {
        name: 'present_trade', label: 'present trade', kind: 'present', activity: 'Presenting the trade',
        stateful: true,
    },
    {
        name: 'decline_trade', label: 'decline trade', kind: 'present', activity: 'Declining the trade',
        stateful: true,
    },
    {
        name: 'repo_read', label: 'repo read', kind: 'read', activity: 'Reading workspace file',
    },
    {
        name: 'repo_edit', label: 'repo edit', kind: 'write', activity: 'Editing workspace file',
        stateful: true,
    },
    {
        name: 'repo_apply', label: 'repo apply', kind: 'write', activity: 'Applying workspace check',
        stateful: true,
    },
    {
        name: 'repo_setup', label: 'repo setup', kind: 'read', activity: 'Checking workspace setup',
    },
    {
        name: 'wake_me', label: 'wake me', kind: 'other', activity: 'Waking you',
    },
    {
        // Offered only while a chart is on screen and the model can see pictures (`shouldOfferChartImageTool`).
        name: 'inspect_chart_image', label: 'chart image', kind: 'read', activity: 'Capturing the chart image',
    },
];
