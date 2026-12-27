/**
 * agentSettings — `settings_read` and `settings_update`, the two tools that let
 * an agent the trader connected manage August's settings
 * (`agentSettingsCatalog` holds the settings and who may change each).
 *
 * BRIDGE ONLY, on purpose. August's own seat keeps its proposal cards: it runs
 * the paper account, and a seat that could raise its own caps mid-trade is the
 * reward hack `PaperBrokerService` is built to stop. The owner gave this to
 * the agents the trader connects (2026-12-27), so it lives where only they can call it.
 *
 * All or nothing on validation: one bad key or value and no setting moves.
 * Every change is on the activity feed with its old and new value.
 */
import type { DeskToolResult } from '../analysis/deskTools/types';
import { appendAutonomyRecord } from '../trade/autonomyLedger';
import {
    AGENT_SETTING_SECTIONS, findAgentSetting, TRADER_ONLY, type AgentSetting, type AgentSettingSection,
} from './agentSettingsCatalog';

const SECTIONS = Object.keys(AGENT_SETTING_SECTIONS) as AgentSettingSection[];
const PREVIEW_CHARS = 200;
const MAX_CHANGES = 20;

export type ProposeOnCard = (args: { target: string; value: unknown; reason: string }) => Promise<Pick<DeskToolResult, 'ok' | 'content'>>;

const short = (v: unknown): unknown => (typeof v === 'string' && v.length > PREVIEW_CHARS
    ? `${v.slice(0, PREVIEW_CHARS)}… (${v.length} characters; read it by key)` : v);
const say = (v: unknown): string => {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return s.length > 60 ? `${s.slice(0, 60)}…` : s || '(empty)';
};
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const row = (s: AgentSetting, whole = false) => ({
    key: s.key, label: s.label, value: whole ? s.value : short(s.value), accepts: s.accepts, change: s.card ? 'trader confirms a card' : 'direct',
});

export const readAgentSettings = async (args: Record<string, unknown>): Promise<unknown> => {
    if (typeof args.key === 'string' && args.key.trim()) {
        const hit = await findAgentSetting(args.key.trim());
        if (!hit) throw new Error(`no setting "${args.key}"; settings_read without a key lists them`);
        return row(hit, true);
    }
    const wanted = args.section === undefined ? SECTIONS : SECTIONS.filter(s => s === args.section);
    if (wanted.length === 0) throw new Error(`no section "${String(args.section)}"; one of: ${SECTIONS.join(', ')}`);
    // A section that cannot be read says so; it never reads as empty.
    const read = await Promise.all(wanted.map(async s => [s, await AGENT_SETTING_SECTIONS[s]().then(list => list.map(x => row(x)), e => ({ unreadable: why(e) }))] as const));
    return { settings: Object.fromEntries(read), traderOnly: TRADER_ONLY };
};

export const updateAgentSettings = async (args: Record<string, unknown>, agent: string, propose: ProposeOnCard): Promise<{ ok: boolean; report: unknown }> => {
    const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 600) : '';
    if (!reason) throw new Error('reason is required: the trader reads it beside the change');
    const changes = args.changes && typeof args.changes === 'object' && !Array.isArray(args.changes) ? Object.entries(args.changes) : [];
    if (changes.length === 0) throw new Error('changes is required: an object of setting key to new value, e.g. {"paper.maxLeverage": 20}');
    if (changes.length > MAX_CHANGES) throw new Error(`at most ${MAX_CHANGES} changes in one call`);

    const plan: Array<{ setting: AgentSetting; next: unknown }> = [];
    const bad: string[] = [];
    for (const [key, next] of changes) {
        const setting = await findAgentSetting(key);
        const refused = setting ? setting.refuse(next) : 'is not a setting an agent can change; settings_read lists them';
        if (!setting || refused) bad.push(`${key} ${refused}`);
        else plan.push({ setting, next });
    }
    if (bad.length > 0) throw new Error(`nothing was changed: ${bad.join('; ')}`);

    const changed: unknown[] = [];
    const waiting: unknown[] = [];
    const failed: unknown[] = [];
    for (const { setting, next } of plan) {
        const { key, value: from } = setting;
        try {
            if (setting.card) {
                const res = await propose({ target: setting.card, value: next, reason });
                if (res.ok) waiting.push({ key, now: from, proposed: next });
                else failed.push({ key, why: res.content });
            } else if (setting.write) {
                await setting.write(next);
                changed.push({ key, from: short(from), to: short(next) });
                appendAutonomyRecord({ subsystem: 'agent', summary: `${agent} set ${key}: ${say(from)} → ${say(next)} — ${reason}`.slice(0, 300), undo: { kind: 'none' } });
            }
        } catch (e) {
            failed.push({ key, why: why(e) });
        }
    }
    return {
        ok: failed.length === 0,
        report: {
            changed,
            ...(waiting.length ? { waitingForTrader: waiting, note: 'NOT changed yet: each one waits on a card in August for the trader to confirm.' } : {}),
            ...(failed.length ? { failed } : {}),
        },
    };
};

export const AGENT_SETTINGS_TOOLS = [
    {
        name: 'settings_read', kind: 'read',
        description: "Read August's settings: each one's key, current value, what it accepts, and whether you change it directly or the trader confirms a card. Also lists what only the trader can change. Pass a section, or a key for its whole text (prompts are cut short in the list).",
        parameters: {
            type: 'object',
            properties: {
                section: { type: 'string', enum: SECTIONS, description: 'Leave out for every section.' },
                key: { type: 'string', description: 'One setting, whole.' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'settings_update', kind: 'write',
        description: "Change August's settings, only as the trader asked. Paper trading, analysis, journal, memory, prompt and model settings change at once. Keys under limits.* guard real trades: they are proposed on a card and change only when the trader confirms, so never report one as changed. If any key or value is not valid, nothing changes. Never loosen a paper limit to get a refused trade through unless the trader asked for that limit.",
        parameters: {
            type: 'object',
            properties: {
                changes: { type: 'object', description: 'Setting key to new value, e.g. {"paper.maxLeverage": 20, "paper.maxConcurrentPositions": 5}. Keys come from settings_read.', additionalProperties: true },
                reason: { type: 'string', description: 'Why, in one sentence. The trader reads it.' },
            },
            required: ['changes', 'reason'],
            additionalProperties: false,
        },
    },
] as const;
