/** Tools that read the market and the chart. */

import type { ToolRegistryEntry } from './types';

export const READ_TOOLS: readonly ToolRegistryEntry[] = [
    {
        name: 'get_price_snapshot', label: 'price snapshot', kind: 'read', activity: 'Reading the price',
        deskGrant: true, marketTool: true, marketRead: true,
    },
    {
        name: 'get_order_book', label: 'order book', kind: 'read', activity: 'Reading the order book',
        deskGrant: true, cacheable: true, marketTool: true, marketRead: true,
    },
    {
        name: 'get_derivatives', label: 'derivatives', kind: 'read', activity: 'Reading derivatives',
        deskGrant: true, cacheable: true, marketTool: true, marketRead: true,
    },
    {
        name: 'get_liquidations', label: 'liquidations', kind: 'read', activity: 'Reading liquidations',
        deskGrant: true, cacheable: true, marketTool: true, marketRead: true,
    },
    {
        name: 'get_session_context', label: 'session', kind: 'read', activity: 'Reading the session',
        deskGrant: true, cacheable: true, marketRead: true,
    },
    {
        name: 'get_market_packet', label: 'hybrid packet', kind: 'read', activity: 'Reading the market',
        deskGrant: true, cacheable: true, stamped: true, marketTool: true, marketRead: true,
    },
    {
        name: 'get_all_timeframes', label: 'all-timeframe compendium', kind: 'read', activity: 'Reading every timeframe',
        deskGrant: true, cacheable: true, stamped: true, marketTool: true, marketRead: true,
    },
    {
        name: 'get_chart_view', label: 'chart view', kind: 'read', activity: 'Reading the chart',
        deskGrant: true, marketTool: true, marketRead: true,
    },
    {
        name: 'get_chart_studies', label: 'chart studies', kind: 'read', activity: 'Reading chart studies',
        deskGrant: true,
    },
    {
        name: 'get_key_levels', label: 'key levels', kind: 'read', activity: 'Reading key levels',
        deskGrant: true,
    },
];
