/**
 * The trader's desktop data for the Settings → Data round trip
 * (`tests/backupRestoreDesktop.test.ts`), shared by the machine that backs up
 * and the fresh machine that restores, so both ends assert the same values.
 *
 * The username carries a space ON PURPOSE: the file store cannot hold one, so
 * every username-scoped key is escaped on its way to a filename — the spelling
 * split where the desktop store defects lived.
 */
import { MessageRole, type Conversation, type UserProfile } from '../../src/types';

export const USER = 'Ace Trader';

/** A chart screenshot as the composer stores it: a data URL. */
export const CHART_IMAGE = `data:image/png;base64,${'iVBORw0KGgoAAAANSUhEUg'.repeat(64)}`;
export const SESSION_IMAGE = `data:image/jpeg;base64,${'/9j/4AAQSkZJRgABAQ'.repeat(48)}`;

export const CONVERSATION: Conversation = {
    id: 'conv-chart',
    timestamp: 1_765_000_000_000,
    title: 'BTC 4h read',
    ocrModel: '',
    moderatorProviderId: '',
    moderatorModel: '',
    leverage: 1,
    messages: [
        {
            id: 'msg-user',
            role: MessageRole.USER,
            text: 'Read this chart.',
            createdAt: '2026-12-01T08:00:00.000Z',
            images: [CHART_IMAGE],
        },
        {
            id: 'msg-model',
            role: MessageRole.AI,
            text: 'Range high at 98.2k; a close above it is the trigger.',
            createdAt: '2026-12-01T08:00:05.000Z',
        },
    ],
};

export const PROFILE: UserProfile = {
    username: USER,
    conversations: [CONVERSATION],
    tradeLog: [],
    tradeSummaries: [],
    finalTradeSummary: null,
    settings: { activeFrameworks: [] },
};

/** The dock's chat sessions: one with an attached screenshot, one text-only. */
export const CHAT_SESSIONS = [
    {
        id: 's-image',
        title: 'Screenshot read',
        createdAt: 1_765_000_100_000,
        updatedAt: 1_765_000_200_000,
        entries: [
            { id: 'e-1', role: 'user', text: 'What is this wick?', tools: [], image: SESSION_IMAGE, at: 1_765_000_100_000 },
            { id: 'e-2', role: 'ai', text: 'A liquidity sweep under the Asia low.', tools: [], at: 1_765_000_110_000 },
        ],
    },
    {
        id: 's-text',
        title: 'Funding check',
        createdAt: 1_765_000_300_000,
        updatedAt: 1_765_000_400_000,
        entries: [
            { id: 'e-3', role: 'user', text: 'Is funding stretched?', tools: [], at: 1_765_000_300_000 },
            { id: 'e-4', role: 'ai', text: 'No: 0.008% per 8h, neutral.', tools: [], at: 1_765_000_310_000 },
        ],
    },
];

export const chatSessionsKey = (user = USER): string => `trade_chat_sessions_v1_${user}`;

/** Raw-localStorage owners (RAW_LOCAL_STORAGE_PREFIXES): their readers call
 *  `localStorage.getItem` directly, so that is where a restore must put them. */
export const RAW_KEYS: Readonly<Record<string, string>> = {
    last_active_user: USER,
    // A plain string, not JSON: travels in the raw-string envelope.
    [`trade_chat_active_v1_${USER}`]: 's-text',
    // `:`-scoped, the second scoping convention.
    [`signal_ledger_v1:${USER}`]: JSON.stringify([
        { v: 1, id: 'sig-1', at: 1_765_000_500_000, type: 'refuse', refusal: { symbol: 'BTCUSDT', reason: 'thin evidence' } },
    ]),
    nav_rail_width_v1: '264',
    [`profile_memory_v1_${USER}`]: JSON.stringify({ traits: ['patient at range edges'], updatedAt: 1_765_000_000_000 }),
};

/** A Preferences-owned store (the notebook): a FILE on desktop. */
export const NOTEBOOK_KEY = `memory_files_v1_${USER}`;
export const NOTEBOOK_VALUE = JSON.stringify({ files: { 'playbook.md': '# Range edges\nFade the first test.' } });
