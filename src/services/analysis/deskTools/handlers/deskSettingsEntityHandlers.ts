/**
 * `desk_settings_write` for the settings that are lists: prompts, strategies, AI providers, bots and groups, MCP
 * servers, backups, and what is on screen.
 *
 * Text that ends up in a prompt passes the same filter as a memory. A saved key is dropped when its address changes,
 * so it is never sent to another server.
 */

import type { DeskToolBody, DeskToolCall, DeskToolResult } from '../types';
import { rejectedResult } from '../toolResults';
import { getActiveUsername } from '../../../../utils/activeUser';
import { getHarnessSettings } from '../../../../utils/harnessSettings';
import { filterMemoryWrite } from '../../../../utils/memoryWriteFilters';
import {
    addCustomProvider, addModelToProvider, loadProviderConfigs,
    removeCustomProvider, removeModelFromProvider, updateProviderConfig,
} from '../../../infrastructure/ProviderConfigService';
import { PREF_KEYS, setPreference } from '../../../infrastructure/PreferencesService';
import { parseApiFormat } from '../../../../types/provider';
import {
    getBots, getGroups, newId, removeBot, removeGroup, saveBot, saveGroup, updateBot, updateGroup,
    type BotMemoryScope,
} from '../../../agents/agentRoster';
import {
    isMcpAvailable, loadMcpServers, refreshMcpServers, saveMcpServers,
} from '../../../infrastructure/mcpClientService';
import { mcpServerSlug, validateMcpServerConfig, type McpServerConfig } from '../../../../utils/mcpClientCore';
import {
    resetAllPromptOverridesForUser, resetPromptOverrideForUser,
    savePromptOverrideForUser, validatePromptOverride,
} from '../../../infrastructure/PromptOverrideService';
import { isRegisteredPromptId } from '../../../../constants/promptIds';
import {
    deleteStrategyDocForUser, saveStrategyDocForUser, updateStrategyDocForUser,
} from '../../../infrastructure/StrategyService';
import { setCaptureEnabled } from '../../../learning/trainingData/captureStore';
import { createBackup } from '../../../infrastructure/BackupService';
import { getAllUsernames } from '../../../infrastructure/dbService';
import { readDeskSettingsSection } from './deskSettingsReaders';

const VALID_SETTINGS_TABS = new Set([
    'profile', 'general', 'models', 'journal', 'instructions',
    'memory', 'actions', 'prompts', 'strategies', 'learn', 'skills', 'paper',
]);

const SETTINGS_TAB_ALIASES: Record<string, string> = {
    analysis: 'general', data: 'actions', providers: 'models', ai: 'models',
    playbooks: 'strategies', health: 'learn',
};

export const emitSettingsWindowEvent = (name: string, detail?: Record<string, unknown>): void => {
    if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;
    try { window.dispatchEvent(new CustomEvent(name, { detail })); } catch { /* headless */ }
};

export const checkPromptSafeText = (text: string): string | null => {
    if (!text.trim()) return null;
    const verdict = filterMemoryWrite(text);
    if (verdict.refused) return verdict.refused;
    if (verdict.sensitive && getHarnessSettings().sensitiveMemoryEnabled !== true) {
        return 'text contains sensitive-category content while sensitive memory is off';
    }
    return null;
};

const optBool = (o: Record<string, unknown>, ...keys: string[]): boolean | undefined => {
    for (const k of keys) if (typeof o[k] === 'boolean') return o[k] as boolean;
    return undefined;
};
const optNum = (o: Record<string, unknown>, ...keys: string[]): number | undefined => {
    for (const k of keys) if (typeof o[k] === 'number' && Number.isFinite(o[k])) return o[k] as number;
    return undefined;
};
const optStr = (o: Record<string, unknown>, ...keys: string[]): string | undefined => {
    for (const k of keys) if (typeof o[k] === 'string') return o[k] as string;
    return undefined;
};

export async function runDeskSettingsEntityWrite(params: {
    call: DeskToolCall;
    section: string;
    action: string;
    patch: Record<string, unknown>;
    user: string;
    isBridge: boolean;
    persistProfileSettings: (u: string, p: { isStrategiesEnabled?: boolean }) => Promise<unknown>;
}): Promise<DeskToolResult | DeskToolBody> {
    const { call, section, action, patch, user, isBridge, persistProfileSettings } = params;
    const activeUser = getActiveUsername() || 'default';
    const isActiveTarget = user.toLowerCase() === activeUser.toLowerCase();

    switch (section) {
        case 'prompts': {
            if (action === 'reset_all') {
                if (patch.confirm !== true && call.arguments.confirm !== true) {
                    return rejectedResult(call, 'desk_settings_write rejected: prompts reset_all requires confirm: true');
                }
                await resetAllPromptOverridesForUser(user);
                return { content: JSON.stringify({ ok: true, updated: 'prompts', resetAll: true, profile: user }), pagingTail: '' };
            }
            const id = (optStr(patch, 'id', 'prompt_id') ?? '').trim();
            if (!id || !isRegisteredPromptId(id)) {
                return rejectedResult(call, `desk_settings_write rejected: "${id}" is not a registered prompt id — call desk_settings_read({"section":"prompts"}) first`);
            }
            if (action === 'reset' || action === 'remove') {
                await resetPromptOverrideForUser(id, user);
                return { content: JSON.stringify({ ok: true, updated: 'prompts', resetId: id, profile: user }), pagingTail: '' };
            }
            if (action !== 'set' && action !== 'update') {
                return rejectedResult(call, `desk_settings_write rejected: unknown prompts action "${action}" (use set|reset|reset_all)`);
            }
            const body = optStr(patch, 'content', 'text');
            if (body === undefined) return rejectedResult(call, 'desk_settings_write rejected: prompts set requires content');
            const err = checkPromptSafeText(body);
            if (err) return rejectedResult(call, `desk_settings_write rejected: ${err}`);
            const warnings = validatePromptOverride(body);
            await savePromptOverrideForUser(id, body, user);
            return { content: JSON.stringify({ ok: true, updated: 'prompts', id, profile: user, warnings }), pagingTail: '' };
        }
        case 'strategies': {
            const enabledMaster = optBool(patch, 'strategiesEnabled', 'strategies_enabled', 'isStrategiesEnabled');
            if (enabledMaster !== undefined || action === 'set_enabled') {
                const v = enabledMaster ?? optBool(patch, 'enabled');
                if (v === undefined) return rejectedResult(call, 'desk_settings_write rejected: strategies set_enabled requires boolean enabled');
                await persistProfileSettings(user, { isStrategiesEnabled: v });
                if (action === 'set_enabled' || (action === 'update' && !optStr(patch, 'id'))) {
                    return { content: JSON.stringify({ ok: true, updated: 'strategies', profile: user, strategiesEnabled: v }), pagingTail: '' };
                }
            }
            if (action === 'add') {
                const sourceName = (optStr(patch, 'sourceName', 'source_name', 'name') ?? '').trim().slice(0, 120);
                const summary = (optStr(patch, 'summary', 'content') ?? '').trim();
                if (!sourceName || !summary) return rejectedResult(call, 'desk_settings_write rejected: strategies add needs sourceName and summary');
                const err = checkPromptSafeText(`${sourceName}\n${summary}`);
                if (err) return rejectedResult(call, `desk_settings_write rejected: ${err}`);
                const id = `strategy_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
                const docs = await saveStrategyDocForUser({
                    id, sourceName, summary, pageCount: 1, charCount: summary.length,
                    createdAt: Date.now(), updatedAt: Date.now(), enabled: optBool(patch, 'enabled') !== false,
                }, user);
                return { content: JSON.stringify({ ok: true, updated: 'strategies', profile: user, id, count: docs.length }), pagingTail: '' };
            }
            if (action === 'update') {
                const id = (optStr(patch, 'id') ?? '').trim();
                if (!id) return rejectedResult(call, 'desk_settings_write rejected: strategies update needs id');
                const docPatch: Record<string, unknown> = {};
                const s = optStr(patch, 'summary', 'content');
                if (s !== undefined) {
                    const err = checkPromptSafeText(s);
                    if (err) return rejectedResult(call, `desk_settings_write rejected: ${err}`);
                    docPatch.summary = s; docPatch.charCount = s.length;
                }
                const en = optBool(patch, 'enabled'); if (en !== undefined) docPatch.enabled = en;
                const sn = optStr(patch, 'sourceName', 'source_name', 'name'); if (sn !== undefined) docPatch.sourceName = sn;
                const found = await updateStrategyDocForUser(id, docPatch, user);
                if (!found) return rejectedResult(call, `desk_settings_write rejected: strategy "${id}" not found`);
                return { content: JSON.stringify({ ok: true, updated: 'strategies', profile: user, id }), pagingTail: '' };
            }
            if (action === 'remove' || action === 'delete') {
                const id = (optStr(patch, 'id') ?? '').trim();
                if (!id) return rejectedResult(call, 'desk_settings_write rejected: strategies remove needs id');
                const found = await deleteStrategyDocForUser(id, user);
                if (!found) return rejectedResult(call, `desk_settings_write rejected: strategy "${id}" not found`);
                return { content: JSON.stringify({ ok: true, updated: 'strategies', profile: user, removedId: id }), pagingTail: '' };
            }
            return rejectedResult(call, `desk_settings_write rejected: unknown strategies action "${action}" (use set_enabled|add|update|remove)`);
        }
        case 'providers': {
            if (!isBridge) return rejectedResult(call, 'desk_settings_write rejected: provider configuration requires full external agent access');
            const configs = await loadProviderConfigs();
            if (action === 'set_active_model') {
                const pairRaw = optStr(patch, 'pair');
                const pid = optStr(patch, 'providerId', 'provider_id') ?? (pairRaw?.includes('::') ? pairRaw.split('::')[0] : '');
                const mid = optStr(patch, 'modelId', 'model_id') ?? (pairRaw?.includes('::') ? pairRaw.split('::').slice(1).join('::') : '');
                const prov = configs.find(c => c.id === pid);
                if (!pid || !mid || !prov) return rejectedResult(call, `desk_settings_write rejected: provider "${pid}" not found or modelId missing`);
                if (prov.models.length > 0 && !prov.models.includes(mid) && prov.selectedModel !== mid) {
                    return rejectedResult(call, `desk_settings_write rejected: model "${mid}" is not registered on provider "${pid}"`);
                }
                const pair = `${pid}::${mid}`;
                await setPreference(PREF_KEYS.CASUAL_CHAT_MODEL, pair);
                try { localStorage.setItem(PREF_KEYS.CASUAL_CHAT_MODEL, pair); } catch { /* ignore */ }
                emitSettingsWindowEvent('august:active-model-sync', { pair });
                return { content: JSON.stringify({ ok: true, updated: 'providers', activeModel: pair }), pagingTail: '' };
            }
            if (action === 'add') {
                const name = (optStr(patch, 'name') ?? '').trim();
                const baseUrl = (optStr(patch, 'baseUrl', 'base_url') ?? '').trim();
                if (!name || !baseUrl) return rejectedResult(call, 'desk_settings_write rejected: providers add needs name and baseUrl');
                const models = Array.isArray(patch.models) ? patch.models.map(String).filter(Boolean) : [];
                await addCustomProvider({
                    id: optStr(patch, 'id'), name, baseUrl, apiKey: optStr(patch, 'apiKey', 'api_key') ?? '',
                    apiFormat: parseApiFormat(optStr(patch, 'apiFormat', 'api_format')), models,
                    selectedModel: optStr(patch, 'selectedModel', 'selected_model') ?? models[0],
                    providerPreset: optStr(patch, 'providerPreset', 'provider_preset'),
                });
            } else if (action === 'update') {
                const id = (optStr(patch, 'id', 'providerId', 'provider_id') ?? '').trim();
                const cur = configs.find(c => c.id === id);
                if (!cur) return rejectedResult(call, `desk_settings_write rejected: provider "${id}" not found`);
                const upd: Record<string, unknown> = {};
                const nextUrl = optStr(patch, 'baseUrl', 'base_url');
                const suppliedKey = optStr(patch, 'apiKey', 'api_key');
                if (nextUrl !== undefined) {
                    upd.baseUrl = nextUrl;
                    // Never forward a saved apiKey to a different endpoint URL.
                    if (nextUrl.trim() !== cur.baseUrl.trim() && suppliedKey === undefined) upd.apiKey = '';
                }
                if (suppliedKey !== undefined) upd.apiKey = suppliedKey;
                for (const [k, aliases] of [['name', ['name']], ['selectedModel', ['selectedModel', 'selected_model']], ['providerPreset', ['providerPreset', 'provider_preset']]] as Array<[string, string[]]>) {
                    const v = optStr(patch, ...aliases); if (v !== undefined) upd[k] = v;
                }
                const fmt = optStr(patch, 'apiFormat', 'api_format'); if (fmt !== undefined) upd.apiFormat = parseApiFormat(fmt);
                const en = optBool(patch, 'isEnabled', 'is_enabled', 'enabled'); if (en !== undefined) upd.isEnabled = en;
                if (Array.isArray(patch.models)) upd.models = patch.models.map(String).filter(Boolean);
                const cw = optNum(patch, 'contextWindowTokens', 'context_window_tokens'); if (cw !== undefined) upd.contextWindowTokens = cw;
                await updateProviderConfig(id, upd);
            } else if (action === 'toggle') {
                const id = (optStr(patch, 'id', 'providerId', 'provider_id') ?? '').trim();
                const current = configs.find(c => c.id === id);
                if (!current) return rejectedResult(call, `desk_settings_write rejected: provider "${id}" not found`);
                await updateProviderConfig(id, { isEnabled: optBool(patch, 'isEnabled', 'is_enabled', 'enabled') ?? !current.isEnabled });
            } else if (action === 'remove' || action === 'delete') {
                const id = (optStr(patch, 'id', 'providerId', 'provider_id') ?? '').trim();
                if (!configs.some(c => c.id === id)) return rejectedResult(call, `desk_settings_write rejected: provider "${id}" not found`);
                await removeCustomProvider(id);
            } else if (action === 'add_model' || action === 'remove_model') {
                const pid = (optStr(patch, 'providerId', 'provider_id', 'id') ?? '').trim();
                const mid = (optStr(patch, 'modelId', 'model_id', 'model') ?? '').trim();
                if (!configs.some(c => c.id === pid) || !mid) return rejectedResult(call, `desk_settings_write rejected: ${action} needs existing providerId and modelId`);
                if (action === 'add_model') await addModelToProvider(pid, mid); else await removeModelFromProvider(pid, mid);
            } else {
                return rejectedResult(call, `desk_settings_write rejected: unknown providers action "${action}"`);
            }
            emitSettingsWindowEvent('august:providers-sync');
            return { content: JSON.stringify({ ok: true, updated: 'providers', ...(await readDeskSettingsSection('providers', user)) }), pagingTail: '' };
        }
        case 'roster': {
            if (action === 'add_bot') {
                const name = (optStr(patch, 'name') ?? '').trim();
                const providerId = (optStr(patch, 'providerId', 'provider_id') ?? '').trim();
                const modelId = (optStr(patch, 'modelId', 'model_id') ?? '').trim();
                if (!name || !providerId || !modelId) return rejectedResult(call, 'desk_settings_write rejected: add_bot needs name, providerId, modelId');
                const customPrompt = optStr(patch, 'customPrompt', 'custom_prompt');
                if (customPrompt) {
                    const err = checkPromptSafeText(customPrompt);
                    if (err) return rejectedResult(call, `desk_settings_write rejected: ${err}`);
                }
                const scopeRaw = optStr(patch, 'memoryScope', 'memory_scope');
                const memoryScope: BotMemoryScope | undefined = scopeRaw === 'global' || scopeRaw === 'personal' || scopeRaw === 'isolated' ? scopeRaw : undefined;
                const bot = {
                    id: newId('bot'), name, title: optStr(patch, 'title'), description: optStr(patch, 'description'),
                    providerId, modelId, memoryScope, customPrompt, avatar: { kind: 'auto' as const }, createdAt: new Date().toISOString(),
                };
                saveBot(bot, user);
                return { content: JSON.stringify({ ok: true, updated: 'roster', profile: user, bot }), pagingTail: '' };
            }
            if (action === 'update_bot') {
                const id = (optStr(patch, 'id') ?? '').trim();
                if (!id || !getBots(user).some(b => b.id === id)) return rejectedResult(call, `desk_settings_write rejected: bot "${id}" not found`);
                const customPrompt = optStr(patch, 'customPrompt', 'custom_prompt');
                if (customPrompt) {
                    const err = checkPromptSafeText(customPrompt);
                    if (err) return rejectedResult(call, `desk_settings_write rejected: ${err}`);
                }
                const bPatch: Record<string, unknown> = {};
                for (const [k, aliases] of [['name', ['name']], ['title', ['title']], ['description', ['description']],
                    ['providerId', ['providerId', 'provider_id']], ['modelId', ['modelId', 'model_id']], ['customPrompt', ['customPrompt', 'custom_prompt']]] as Array<[string, string[]]>) {
                    const v = optStr(patch, ...aliases); if (v !== undefined) bPatch[k] = v;
                }
                const sc = optStr(patch, 'memoryScope', 'memory_scope');
                if (sc === 'global' || sc === 'personal' || sc === 'isolated') bPatch.memoryScope = sc;
                updateBot(id, bPatch, user);
            } else if (action === 'remove_bot') {
                const id = (optStr(patch, 'id') ?? '').trim();
                if (!id || !getBots(user).some(b => b.id === id)) return rejectedResult(call, `desk_settings_write rejected: bot "${id}" not found`);
                removeBot(id, user);
            } else if (action === 'add_group') {
                const memberIds = Array.isArray(patch.memberIds ?? patch.member_ids)
                    ? ((patch.memberIds ?? patch.member_ids) as unknown[]).map(String).filter(Boolean) : [];
                if (memberIds.length === 0) return rejectedResult(call, 'desk_settings_write rejected: add_group needs non-empty memberIds');
                const group = { id: newId('group'), name: optStr(patch, 'name'), memberIds, createdAt: new Date().toISOString() };
                saveGroup(group, user);
                return { content: JSON.stringify({ ok: true, updated: 'roster', profile: user, group }), pagingTail: '' };
            } else if (action === 'update_group') {
                const id = (optStr(patch, 'id') ?? '').trim();
                if (!id || !getGroups(user).some(g => g.id === id)) return rejectedResult(call, `desk_settings_write rejected: group "${id}" not found`);
                const gPatch: { name?: string; memberIds?: string[] } = {};
                const nm = optStr(patch, 'name'); if (nm !== undefined) gPatch.name = nm;
                if (Array.isArray(patch.memberIds ?? patch.member_ids)) gPatch.memberIds = ((patch.memberIds ?? patch.member_ids) as unknown[]).map(String).filter(Boolean);
                updateGroup(id, gPatch, user);
            } else if (action === 'remove_group') {
                const id = (optStr(patch, 'id') ?? '').trim();
                if (!id || !getGroups(user).some(g => g.id === id)) return rejectedResult(call, `desk_settings_write rejected: group "${id}" not found`);
                removeGroup(id, user);
            } else {
                return rejectedResult(call, `desk_settings_write rejected: unknown roster action "${action}"`);
            }
            return { content: JSON.stringify({ ok: true, updated: 'roster', ...(await readDeskSettingsSection('roster', user)) }), pagingTail: '' };
        }
        case 'mcp': {
            if (!isBridge) return rejectedResult(call, 'desk_settings_write rejected: outbound MCP server management requires full external agent access');
            if (!isMcpAvailable()) return rejectedResult(call, 'desk_settings_write rejected: outbound MCP servers require the August Desktop app');
            if (action === 'refresh') {
                if (!isActiveTarget) return rejectedResult(call, 'desk_settings_write rejected: mcp refresh only applies to the active UI profile');
                await refreshMcpServers();
                return { content: JSON.stringify({ ok: true, updated: 'mcp', refreshed: true, ...(await readDeskSettingsSection('mcp', user)) }), pagingTail: '' };
            }
            const existing = await loadMcpServers(user);
            let nextList: McpServerConfig[];
            if (action === 'add' || action === 'update') {
                const name = (optStr(patch, 'name') ?? '').trim();
                const id = (optStr(patch, 'id') ?? '').trim() || mcpServerSlug(name || `mcp-${Date.now()}`);
                const cur = existing.find(s => s.id === id);
                if (action === 'add' && cur) return rejectedResult(call, `desk_settings_write rejected: MCP server "${id}" already exists (use action:"update")`);
                if (action === 'update' && !cur) return rejectedResult(call, `desk_settings_write rejected: MCP server "${id}" not found`);
                const nextCommand = optStr(patch, 'command') ?? cur?.command;
                const nextArgs = Array.isArray(patch.args) ? patch.args.map(String) : cur?.args;
                const nextUrl = optStr(patch, 'url') ?? cur?.url;
                const endpointChanged = Boolean(cur && (
                    nextCommand !== cur.command || nextUrl !== cur.url || JSON.stringify(nextArgs ?? []) !== JSON.stringify(cur.args ?? [])
                ));
                const nextEnv = patch.env === null ? undefined
                    : (patch.env && typeof patch.env === 'object' ? patch.env as Record<string, string> : (endpointChanged ? undefined : cur?.env));
                const nextHeaders = patch.headers === null ? undefined
                    : (patch.headers && typeof patch.headers === 'object' ? patch.headers as Record<string, string> : (endpointChanged ? undefined : cur?.headers));
                const validated = validateMcpServerConfig({
                    ...(cur ?? {}), id, name: name || cur?.name || id, transport: optStr(patch, 'transport') ?? cur?.transport ?? 'stdio',
                    command: nextCommand, args: nextArgs, url: nextUrl, env: nextEnv, headers: nextHeaders,
                    allowWrites: optBool(patch, 'allowWrites', 'allow_writes') ?? cur?.allowWrites ?? false,
                    enabled: optBool(patch, 'enabled') ?? cur?.enabled ?? true,
                });
                if (!validated.ok) return rejectedResult(call, `desk_settings_write rejected: ${validated.error}`);
                nextList = cur ? existing.map(s => (s.id === id ? validated.config : s)) : [...existing, validated.config];
            } else if (action === 'toggle') {
                const id = (optStr(patch, 'id') ?? '').trim();
                const cur = existing.find(s => s.id === id);
                if (!cur) return rejectedResult(call, `desk_settings_write rejected: MCP server "${id}" not found`);
                nextList = existing.map(s => (s.id === id ? { ...s, enabled: optBool(patch, 'enabled') ?? !s.enabled } : s));
            } else if (action === 'remove' || action === 'delete') {
                const id = (optStr(patch, 'id') ?? '').trim();
                if (!existing.some(s => s.id === id)) return rejectedResult(call, `desk_settings_write rejected: MCP server "${id}" not found`);
                nextList = existing.filter(s => s.id !== id);
            } else {
                return rejectedResult(call, `desk_settings_write rejected: unknown mcp action "${action}"`);
            }
            const saved = await saveMcpServers(nextList, user);
            if (!saved.ok) return rejectedResult(call, `desk_settings_write rejected: ${saved.error}`);
            return { content: JSON.stringify({ ok: true, updated: 'mcp', ...(await readDeskSettingsSection('mcp', user)) }), pagingTail: '' };
        }
        case 'data': {
            if (action === 'create_backup') {
                const meta = await createBackup(user);
                if (!meta) return rejectedResult(call, 'desk_settings_write rejected: backup failed');
                return { content: JSON.stringify({ ok: true, updated: 'data', backup: meta }), pagingTail: '' };
            }
            if (action !== 'update' && action !== 'set_training_capture') {
                return rejectedResult(call, `desk_settings_write rejected: unknown data action "${action}" (use update|set_training_capture|create_backup)`);
            }
            const cap = optBool(patch, 'trainingCapture', 'training_capture', 'enabled');
            if (cap === undefined) return rejectedResult(call, 'desk_settings_write rejected: trainingCapture boolean is required');
            setCaptureEnabled(cap);
            return { content: JSON.stringify({ ok: true, updated: 'data', ...(await readDeskSettingsSection('data', user)) }), pagingTail: '' };
        }
        case 'ui': {
            if (action === 'switch_profile') {
                if (!isBridge) return rejectedResult(call, 'desk_settings_write rejected: switching the active UI profile is only available to external agents');
                const name = (optStr(patch, 'name', 'profile') ?? '').trim();
                const all = await getAllUsernames();
                const match = all.find(u => u.toLowerCase() === name.toLowerCase());
                if (!match) return rejectedResult(call, `desk_settings_write rejected: profile "${name}" does not exist`);
                emitSettingsWindowEvent('august:switch-profile', { username: match });
                return { content: JSON.stringify({ ok: true, updated: 'ui', switchedUiProfile: match }), pagingTail: '' };
            }
            if (action === 'navigate_surface' || action === 'navigate') {
                const raw = (optStr(patch, 'surface') ?? '').trim().toLowerCase();
                if (raw === 'journal' || raw === 'learn' || raw === 'skills') {
                    emitSettingsWindowEvent('august:open-settings', { section: raw });
                    return { content: JSON.stringify({ ok: true, updated: 'ui', openedSettings: raw }), pagingTail: '' };
                }
                const mapped = raw === 'analyze' || raw === 'desk' ? 'trade' : raw;
                if (!['trade', 'agents', 'settings'].includes(mapped)) {
                    return rejectedResult(call, 'desk_settings_write rejected: surface must be trade (analyze) | agents | settings | journal | learn | skills');
                }
                emitSettingsWindowEvent('august:navigate-surface', { surface: mapped });
                return { content: JSON.stringify({ ok: true, updated: 'ui', surface: mapped }), pagingTail: '' };
            }
            if (action === 'open_settings') {
                const raw = (optStr(patch, 'settingsSection', 'settings_section', 'tab') ?? 'general').trim().toLowerCase();
                const resolved = SETTINGS_TAB_ALIASES[raw] ?? raw;
                if (!VALID_SETTINGS_TABS.has(resolved)) {
                    return rejectedResult(call, `desk_settings_write rejected: unknown settings section "${raw}"`);
                }
                emitSettingsWindowEvent('august:open-settings', { section: resolved });
                return { content: JSON.stringify({ ok: true, updated: 'ui', openedSettings: resolved }), pagingTail: '' };
            }
            if (action === 'close_settings') {
                emitSettingsWindowEvent('august:close-settings');
                return { content: JSON.stringify({ ok: true, updated: 'ui', closedSettings: true }), pagingTail: '' };
            }
            return rejectedResult(call, `desk_settings_write rejected: unknown ui action "${action}"`);
        }
        default:
            return rejectedResult(call, `desk_settings_write rejected: unknown section "${section}". Valid: analysis, risk, paper, memory, journal, instructions, prompts, strategies, providers, roster, mcp, data, ui.`);
    }
}
